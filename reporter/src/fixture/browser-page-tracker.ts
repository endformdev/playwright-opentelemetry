import type {
	BrowserContext,
	ConsoleMessage,
	Page,
	Request,
} from "@playwright/test";
import { generateSpanId } from "../shared/otel";
import {
	ATTR_BROWSER_CONTEXT_ID,
	ATTR_BROWSER_PAGE_ID,
} from "../shared/step-attribution";
import {
	BROWSER_SERVICE_NAME,
	type FixtureSpan,
	type TestTraceContext,
} from "./trace-context";

const BROWSER_PAGE_SPAN_NAME = "browser.page";
const BROWSER_ROUTE_SPAN_NAME = "browser.route";
const SPAN_STATUS_CODE_UNSET = 0;

type NavigationType = "document" | "same-document";

interface PageState {
	pageId: string;
	contextId?: string;
	documentIndex: number;
	routeIndex: number;
	lastUrl: string;
	documentUrl?: string;
	activeDocumentSpan?: ActiveBrowserSpan;
	activeRouteSpan?: ActiveBrowserSpan;
}

interface ActiveBrowserSpan {
	span: FixtureSpan;
	url: string;
}

export class BrowserPageTracker {
	private nextContextId = 0;
	private nextPageId = 0;
	private contextIds = new WeakMap<BrowserContext, string>();
	private contextIdsByGuid = new Map<string, string>();
	private pageIdsByGuid = new Map<string, string>();
	private pageContextIdsByGuid = new Map<string, string>();
	private pageStates = new WeakMap<Page, PageState>();
	private pages = new Set<Page>();
	private unregisteredPages = new WeakSet<Page>();

	constructor(private readonly traceContext: TestTraceContext) {}

	/** Assigns (or returns) the per-test `browser.context.id` for `context`. */
	registerContext(context: BrowserContext): string {
		return this.contextIdFor(context);
	}

	/** The `browser.context.id` (`ctx-0`, `ctx-1`, ...) for this context. */
	contextIdFor(context: BrowserContext): string {
		let contextId = this.contextIds.get(context);
		if (!contextId) {
			contextId = `ctx-${this.nextContextId++}`;
			this.contextIds.set(context, contextId);
		}
		const guid = guidOf(context);
		if (guid) {
			this.contextIdsByGuid.set(guid, contextId);
		}
		return contextId;
	}

	/** The `browser.context.id` for `page`'s owning context, if known. */
	contextIdForPage(page: Page): string | undefined {
		return this.stateFor(page).contextId;
	}

	/** Looks up `browser.context.id` by Playwright's internal context guid. */
	contextIdForGuid(guid: string): string | undefined {
		return this.contextIdsByGuid.get(guid);
	}

	/** Looks up `browser.page.id` by Playwright's internal page guid. */
	pageIdForGuid(guid: string): string | undefined {
		return this.pageIdsByGuid.get(guid);
	}

	/** Looks up the owning `browser.context.id` by Playwright's internal page guid. */
	contextIdForPageGuid(guid: string): string | undefined {
		return this.pageContextIdsByGuid.get(guid);
	}

	registerPage(page: Page, context?: BrowserContext): void {
		this.unregisteredPages.delete(page);
		const state = this.stateFor(page, context);
		this.pages.add(page);
		const url = safePageUrl(page);
		if (!state.activeDocumentSpan && isNavigatedUrl(url)) {
			this.startDocumentPageSpan(page, url, new Date());
		}
	}

	/** The `browser.page.id` used for this page's spans and screenshots. */
	pageIdFor(page: Page): string {
		return this.stateFor(page).pageId;
	}

	unregisterPage(page: Page, endTime = new Date()): void {
		this.finishPageSpans(page, endTime);
		this.pages.delete(page);
		this.unregisteredPages.add(page);
	}

	finishAll(endTime = new Date()): void {
		for (const page of this.pages) {
			this.finishPageSpans(page, endTime);
		}
		this.pages.clear();
	}

	startDocumentNavigation(request: Request): void {
		if (!isMainFrameNavigationRequest(request)) {
			return;
		}

		const page = pageForRequest(request);
		if (!page) {
			return;
		}

		this.startDocumentPageSpan(page, request.url(), new Date());
	}

	handleFrameNavigated(page: Page, url: string): void {
		const state = this.stateFor(page);
		const previousUrl = state.lastUrl;
		state.lastUrl = url;

		if (!state.activeDocumentSpan) {
			if (isNavigatedUrl(url)) {
				this.startDocumentPageSpan(page, url, new Date());
			}
			return;
		}

		if (!previousUrl || previousUrl === "about:blank") {
			if (
				state.activeDocumentSpan.url === "about:blank" &&
				isNavigatedUrl(url)
			) {
				this.startDocumentPageSpan(page, url, new Date());
			}
			return;
		}

		if (
			!shouldCreateSameDocumentPageSpan(
				previousUrl,
				url,
				state.activeRouteSpan?.url,
			)
		) {
			return;
		}

		this.startRouteSpan(page, url, previousUrl, new Date());
	}

	getNetworkParent(request: Request): {
		spanId: string;
		routeAssociation: "active-route" | "active-page" | "root";
		pageId?: string;
		contextId?: string;
	} {
		const page = pageForRequest(request);
		if (!page) {
			return {
				spanId: this.traceContext.rootSpanId,
				routeAssociation: "root",
			};
		}

		const state = this.stateFor(page);
		const attribution = {
			pageId: state.pageId,
			...(state.contextId ? { contextId: state.contextId } : {}),
		};
		if (state.activeRouteSpan) {
			return {
				spanId: state.activeRouteSpan.span.spanId,
				routeAssociation: "active-route",
				...attribution,
			};
		}

		if (state.activeDocumentSpan) {
			return {
				spanId: state.activeDocumentSpan.span.spanId,
				routeAssociation: "active-page",
				...attribution,
			};
		}

		return {
			spanId: this.traceContext.rootSpanId,
			routeAssociation: "root",
			...attribution,
		};
	}

	/**
	 * Re-resolves a request that initially fell back to `"root"` (for example,
	 * a popup's initial document request emitted before Playwright linked the
	 * popup's frame to its page). When the request is a main-frame navigation,
	 * ensures the popup's document span exists and backdates its `startTime` to
	 * cover the request.
	 */
	reconcileRootRequest(
		request: Request,
		requestStartTimeMs?: number,
	):
		| {
				spanId: string;
				routeAssociation: "active-route" | "active-page";
				pageId: string;
				contextId?: string;
		  }
		| undefined {
		const page = pageForRequest(request);
		if (!page) {
			return undefined;
		}

		const isMainNav = isMainFrameNavigationRequest(request);
		const state = isMainNav ? this.stateFor(page) : this.pageStates.get(page);
		if (!state) {
			return undefined;
		}

		const attribution = {
			pageId: state.pageId,
			...(state.contextId ? { contextId: state.contextId } : {}),
		};

		if (isMainNav) {
			const startTime = validDateFromMs(requestStartTimeMs);
			if (!state.activeDocumentSpan) {
				if (this.unregisteredPages.has(page) || isPageClosed(page)) {
					return undefined;
				}
				this.startDocumentPageSpan(
					page,
					request.url(),
					startTime ?? new Date(),
				);
			} else if (
				startTime &&
				startTime.getTime() < state.activeDocumentSpan.span.startTime.getTime()
			) {
				state.activeDocumentSpan.span.startTime = startTime;
			}
			return state.activeDocumentSpan
				? {
						spanId: state.activeDocumentSpan.span.spanId,
						routeAssociation: "active-page",
						...attribution,
					}
				: undefined;
		}

		if (state.activeRouteSpan) {
			return {
				spanId: state.activeRouteSpan.span.spanId,
				routeAssociation: "active-route",
				...attribution,
			};
		}

		if (state.activeDocumentSpan) {
			return {
				spanId: state.activeDocumentSpan.span.spanId,
				routeAssociation: "active-page",
				...attribution,
			};
		}

		return undefined;
	}

	recordConsoleMessage(
		page: Page,
		message: ConsoleMessage,
		time = new Date(),
	): void {
		const activeSpan = this.ensureActiveBrowserSpan(page, time);
		if (!activeSpan) {
			return;
		}

		const type = message.type();
		const attributes: Record<string, string | number | boolean | string[]> = {
			message: message.text(),
			"browser.console.type": type,
			"severity.text": consoleSeverityText(type),
		};

		const location = message.location();
		if (location.url) {
			attributes["code.file.path"] = location.url;
		}
		const line = consoleLocationLine(location);
		if (line !== undefined) {
			attributes["code.line.number"] = line + 1;
		}

		activeSpan.events.push({
			name: "log",
			time,
			attributes,
		});
	}

	recordPageError(page: Page, error: Error, time = new Date()): void {
		const activeSpan = this.ensureActiveBrowserSpan(page, time);
		if (!activeSpan) {
			return;
		}

		const attributes: Record<string, string | number | boolean | string[]> = {};
		if (error.name) {
			attributes["exception.type"] = error.name;
		}
		if (error.message) {
			attributes["exception.message"] = error.message;
		}
		if (error.stack) {
			attributes["exception.stacktrace"] = error.stack;
		}

		activeSpan.events.push({
			name: "exception",
			time,
			attributes,
		});
	}

	private startDocumentPageSpan(
		page: Page,
		url: string,
		startTime: Date,
	): void {
		const state = this.stateFor(page);
		this.pages.add(page);
		this.finishPageSpans(page, startTime);
		state.documentIndex += 1;
		state.routeIndex = -1;

		const span = this.createBrowserSpan({
			pageId: state.pageId,
			contextId: state.contextId,
			documentIndex: state.documentIndex,
			name: BROWSER_PAGE_SPAN_NAME,
			url,
			navigationType: "document",
			parentSpanId: this.traceContext.rootSpanId,
			startTime,
		});

		state.activeDocumentSpan = { span, url };
		state.documentUrl = url;
		state.lastUrl = url;
		this.traceContext.addSpan(span);
	}

	private startRouteSpan(
		page: Page,
		url: string,
		previousUrl: string,
		startTime: Date,
	): void {
		const state = this.stateFor(page);
		this.pages.add(page);
		this.finishRouteSpan(state, startTime);

		const span = this.createBrowserSpan({
			pageId: state.pageId,
			contextId: state.contextId,
			routeIndex: ++state.routeIndex,
			name: BROWSER_ROUTE_SPAN_NAME,
			url,
			navigationType: "same-document",
			parentSpanId:
				state.activeDocumentSpan?.span.spanId ?? this.traceContext.rootSpanId,
			startTime,
			previousUrl,
			documentUrl: state.documentUrl,
		});

		state.activeRouteSpan = { span, url };
		this.traceContext.addSpan(span);
	}

	private finishPageSpans(page: Page, endTime: Date): void {
		const state = this.pageStates.get(page);
		if (!state) {
			return;
		}

		this.finishRouteSpan(state, endTime);
		if (state.activeDocumentSpan) {
			state.activeDocumentSpan.span.endTime = endTime;
			state.activeDocumentSpan = undefined;
		}
	}

	private finishRouteSpan(state: PageState, endTime: Date): void {
		if (state.activeRouteSpan) {
			state.activeRouteSpan.span.endTime = endTime;
			state.activeRouteSpan = undefined;
		}
	}

	private getActiveBrowserSpan(page: Page): FixtureSpan | undefined {
		const state = this.pageStates.get(page);
		return state?.activeRouteSpan?.span ?? state?.activeDocumentSpan?.span;
	}

	private ensureActiveBrowserSpan(
		page: Page,
		time: Date,
	): FixtureSpan | undefined {
		const existing = this.getActiveBrowserSpan(page);
		if (existing) {
			return existing;
		}
		if (this.unregisteredPages.has(page) || isPageClosed(page)) {
			return undefined;
		}
		const url = safePageUrl(page) || "about:blank";
		this.startDocumentPageSpan(page, url, time);
		return this.getActiveBrowserSpan(page);
	}

	private stateFor(page: Page, context?: BrowserContext): PageState {
		const resolvedContext = context ?? safePageContext(page);
		const contextId = resolvedContext
			? this.contextIdFor(resolvedContext)
			: undefined;

		let state = this.pageStates.get(page);
		if (!state) {
			state = {
				pageId: `page-${this.nextPageId++}`,
				contextId,
				lastUrl: safePageUrl(page),
				documentIndex: -1,
				routeIndex: -1,
			};
			this.pageStates.set(page, state);
		} else if (contextId && !state.contextId) {
			state.contextId = contextId;
			if (
				state.activeDocumentSpan &&
				!state.activeDocumentSpan.span.attributes[ATTR_BROWSER_CONTEXT_ID]
			) {
				state.activeDocumentSpan.span.attributes[ATTR_BROWSER_CONTEXT_ID] =
					contextId;
			}
			if (
				state.activeRouteSpan &&
				!state.activeRouteSpan.span.attributes[ATTR_BROWSER_CONTEXT_ID]
			) {
				state.activeRouteSpan.span.attributes[ATTR_BROWSER_CONTEXT_ID] =
					contextId;
			}
		}

		const pageGuid = guidOf(page);
		if (pageGuid) {
			this.pageIdsByGuid.set(pageGuid, state.pageId);
			if (state.contextId) {
				this.pageContextIdsByGuid.set(pageGuid, state.contextId);
			}
		}

		return state;
	}

	private createBrowserSpan({
		pageId,
		contextId,
		documentIndex,
		routeIndex,
		name,
		url,
		navigationType,
		parentSpanId,
		startTime,
		previousUrl,
		documentUrl,
	}: {
		pageId: string;
		contextId?: string;
		documentIndex?: number;
		routeIndex?: number;
		name: string;
		url: string;
		navigationType: NavigationType;
		parentSpanId: string;
		startTime: Date;
		previousUrl?: string;
		documentUrl?: string;
	}): FixtureSpan {
		return {
			traceId: this.traceContext.traceId,
			spanId: generateSpanId(),
			parentSpanId,
			name,
			startTime,
			endTime: startTime,
			status: { code: SPAN_STATUS_CODE_UNSET },
			attributes: pageAttributes({
				pageId,
				contextId,
				documentIndex,
				routeIndex,
				url,
				navigationType,
				previousUrl,
				documentUrl,
			}),
			events: [],
			serviceName: BROWSER_SERVICE_NAME,
		};
	}
}

function consoleSeverityText(type: string): string {
	switch (type) {
		case "debug":
			return "DEBUG";
		case "warning":
			return "WARN";
		case "error":
		case "assert":
			return "ERROR";
		case "trace":
			return "TRACE";
		default:
			return "INFO";
	}
}

type ConsoleLocation = ReturnType<ConsoleMessage["location"]> & {
	line?: number;
	column?: number;
};

function consoleLocationLine(location: ConsoleLocation): number | undefined {
	return location.line ?? location.lineNumber;
}

function pageAttributes({
	pageId,
	contextId,
	documentIndex,
	routeIndex,
	url,
	navigationType,
	previousUrl,
	documentUrl,
}: {
	pageId: string;
	contextId?: string;
	documentIndex?: number;
	routeIndex?: number;
	url: string;
	navigationType: NavigationType;
	previousUrl?: string;
	documentUrl?: string;
}): Record<string, string | number | boolean> {
	const attributes: Record<string, string | number | boolean> = {
		"browser.resource.type": navigationType === "document" ? "page" : "route",
		[ATTR_BROWSER_PAGE_ID]: pageId,
		"browser.page.navigation.type": navigationType,
		"url.full": url,
	};

	if (contextId) {
		attributes[ATTR_BROWSER_CONTEXT_ID] = contextId;
	}

	try {
		const parsedUrl = new URL(url);
		attributes["url.path"] = parsedUrl.pathname;
		if (parsedUrl.search) {
			attributes["url.query"] = parsedUrl.search.slice(1);
		}
	} catch {
		// Leave only url.full for non-standard browser URLs.
	}

	if (documentIndex !== undefined) {
		attributes["browser.page.navigation.index"] = documentIndex;
	}
	if (routeIndex !== undefined) {
		attributes["browser.route.navigation.index"] = routeIndex;
	}

	if (previousUrl) {
		attributes["browser.route.previous_url"] = previousUrl;
	}

	if (documentUrl) {
		attributes["browser.document.url"] = documentUrl;
	}

	return attributes;
}

function isMainFrameNavigationRequest(request: Request): boolean {
	if (!request.isNavigationRequest()) {
		return false;
	}

	try {
		const frame = request.frame();
		return frame === frame.page().mainFrame();
	} catch {
		return false;
	}
}

export function pageForRequest(request: Request): Page | undefined {
	try {
		return request.frame().page();
	} catch {
		return undefined;
	}
}

function stripHash(url: string): string {
	try {
		const parsed = new URL(url);
		parsed.hash = "";
		return parsed.toString();
	} catch {
		return url.split("#")[0] ?? url;
	}
}

function isNavigatedUrl(url: string): boolean {
	return Boolean(url) && url !== "about:blank";
}

function safePageUrl(page: Page): string {
	try {
		return typeof page.url === "function" ? page.url() : "";
	} catch {
		return "";
	}
}

function safePageContext(page: Page): BrowserContext | undefined {
	try {
		return typeof page.context === "function" ? page.context() : undefined;
	} catch {
		return undefined;
	}
}

function guidOf(target: unknown): string | undefined {
	const guid = (target as { _guid?: unknown } | null | undefined)?._guid;
	return typeof guid === "string" && guid.length > 0 ? guid : undefined;
}

function isPageClosed(page: Page): boolean {
	try {
		return typeof page.isClosed === "function" ? page.isClosed() : false;
	} catch {
		return false;
	}
}

function validDateFromMs(ms: number | undefined): Date | undefined {
	if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
		return undefined;
	}
	return new Date(ms);
}

export function shouldCreateSameDocumentPageSpan(
	previousUrl: string,
	nextUrl: string,
	activePageUrl?: string,
): boolean {
	if (activePageUrl && stripHash(activePageUrl) === stripHash(nextUrl)) {
		return false;
	}

	return stripHash(previousUrl) !== stripHash(nextUrl);
}
