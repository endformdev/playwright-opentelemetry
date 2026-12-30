import type {
	BrowserContext,
	ConsoleMessage,
	Frame,
	Page,
	Request,
	Response,
	Route,
	WebError,
} from "@playwright/test";
import {
	ATTR_BROWSER_CONTEXT_ID,
	ATTR_BROWSER_PAGE_ID,
} from "../shared/step-attribution";
import {
	type BrowserPageTracker,
	pageForRequest,
} from "./browser-page-tracker";
import {
	propagateRouteTraceHeaders,
	storeRequestTraceContext,
} from "./network-propagator";
import { fixtureCaptureRequestResponse } from "./request-response-capture";
import type { FixtureSpan, TestTraceContext } from "./trace-context";

/**
 * Max time fixture teardown waits for in-flight network captures to finish
 * before letting Playwright close contexts/pages and allowing
 * `browserPageTracker` and `testTraceContext` to flush spans.
 */
export const PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS = 500;

export function waitForSettledWithTimeout(
	pending: Iterable<Promise<void>>,
	timeoutMs: number,
): Promise<void> {
	let timeout: NodeJS.Timeout | undefined;
	return Promise.race([
		Promise.all(pending).then(() => {}),
		new Promise<void>((resolve) => {
			timeout = setTimeout(resolve, timeoutMs);
			timeout.unref();
		}),
	]).finally(() => {
		clearTimeout(timeout);
	});
}

type RouteHandler = (route: Route, request: Request) => Promise<void>;

interface TrackedContext {
	pendingRequests: Map<Request, Response>;
	routeInstalled: Promise<void>;
	routeHandler?: RouteHandler;
	onRequest: (request: Request) => void;
	onResponse: (response: Response) => void;
	onRequestCompleted: (request: Request) => void;
	onConsole: (message: ConsoleMessage) => void;
	onWebError: (webError: WebError) => void;
	onPage: (page: Page) => void;
	onClose: () => void;
}

interface TrackedPage {
	context: BrowserContext;
	onClose: () => void;
	onConsole: (message: ConsoleMessage) => void;
	onPageError: (error: Error) => void;
	onFrameNavigated: (frame: Frame) => void;
}

/**
 * Captures network requests, console messages, page errors, and navigations
 * across every browser context and page opened during a test (main `page`
 * fixture, additional tabs via `context.newPage()`, popups, and contexts from
 * `browser.newContext()` / `browser.newPage()`, including contexts created in
 * `beforeAll` or worker-scoped fixtures).
 */
export class BrowserContextCapture {
	private readonly contexts = new Map<BrowserContext, TrackedContext>();
	private readonly pages = new Map<Page, TrackedPage>();
	private readonly seenConsoleMessages = new WeakMap<
		Page,
		WeakSet<ConsoleMessage>
	>();
	private readonly seenPageErrors = new WeakMap<Page, WeakSet<Error>>();
	private readonly unresolvedRootRequests = new Map<
		Request,
		FixtureSpan | undefined
	>();
	private readonly inFlightCaptures = new Set<Promise<void>>();
	private stopped = false;

	constructor(
		private readonly traceContext: TestTraceContext,
		private readonly browserPageTracker: BrowserPageTracker,
		private readonly options: { propagateTraceHeaders: boolean },
	) {}

	/**
	 * Starts capturing events on `context` and all of its current and future
	 * pages. Idempotent: repeated calls return the same route-installation
	 * promise so callers (such as the `context` fixture) can await it even if
	 * `browser.on("context")` already registered the context.
	 */
	addContext(context: BrowserContext): Promise<void> {
		if (this.stopped) {
			return Promise.resolve();
		}

		const existing = this.contexts.get(context);
		if (existing) {
			return existing.routeInstalled;
		}

		const contextId = this.browserPageTracker.registerContext(context);

		// Keep each response until the request ends so capture has its final timing.
		const pendingRequests = new Map<Request, Response>();

		const onRequest = (request: Request) => {
			this.browserPageTracker.startDocumentNavigation(request);
			const networkParent = this.browserPageTracker.getNetworkParent(request);
			const page = pageForRequest(request);
			const pageId =
				networkParent.pageId ??
				(page ? this.browserPageTracker.pageIdFor(page) : undefined);
			storeRequestTraceContext({
				request,
				traceContext: this.traceContext,
				parentSpanId: networkParent.spanId,
				routeAssociation: networkParent.routeAssociation,
				pageId,
				contextId: networkParent.contextId ?? contextId,
			});
			if (networkParent.routeAssociation === "root" && !page) {
				this.unresolvedRootRequests.set(request, undefined);
			}
		};

		const onResponse = (response: Response) => {
			pendingRequests.set(response.request(), response);
		};

		const onRequestCompleted = (request: Request) => {
			const response = pendingRequests.get(request);
			pendingRequests.delete(request);

			if (!response) {
				return;
			}

			this.capture(request, response);
		};

		// Subscribing on the context keeps Playwright's server-side "console"
		// subscription active before a popup finishes initializing, avoiding a
		// race where early popup console messages are dropped.
		const onConsole = (message: ConsoleMessage) => {
			const page = safeConsoleMessagePage(message);
			if (!page) {
				return;
			}
			this.recordConsoleMessage(page, message);
		};

		const onWebError = (webError: WebError) => {
			const page = safeWebErrorPage(webError);
			if (!page) {
				return;
			}
			this.recordPageError(page, webError.error());
		};

		const onPage = (page: Page) => {
			this.addPage(context, page);
		};

		const onClose = () => {
			this.detachContext(context, { contextClosed: true });
		};

		let routeHandler: RouteHandler | undefined;
		let routeInstalled = Promise.resolve();
		const tracked: TrackedContext = {
			pendingRequests,
			routeInstalled,
			routeHandler,
			onRequest,
			onResponse,
			onRequestCompleted,
			onConsole,
			onWebError,
			onPage,
			onClose,
		};

		context.on("request", onRequest);
		context.on("response", onResponse);
		context.on("requestfinished", onRequestCompleted);
		// Browsers can reject a script after receiving an HTTP error response.
		context.on("requestfailed", onRequestCompleted);
		context.on("console", onConsole);
		context.on("weberror", onWebError);
		context.on("page", onPage);
		context.on("close", onClose);

		// Register before installing the route so listeners are always detachable
		// even if `context.route` throws synchronously (for example in mocks).
		this.contexts.set(context, tracked);

		// Installing any route can disable the browser's HTTP cache.
		if (this.options.propagateTraceHeaders) {
			routeHandler = async (route, request) => {
				const requestContext = this.traceContext.requestContexts.get(request);

				if (requestContext) {
					await propagateRouteTraceHeaders({
						route,
						request,
						traceId: this.traceContext.traceId,
						spanId: requestContext.spanId,
					});
					return;
				}

				await route.fallback();
			};
			tracked.routeHandler = routeHandler;
			try {
				routeInstalled = Promise.resolve(context.route("**", routeHandler))
					.then(() => {})
					.catch(() => {
						// The context can close before route registration completes.
					});
			} catch {
				routeInstalled = Promise.resolve();
			}
			tracked.routeInstalled = routeInstalled;
		}

		for (const page of safeContextPages(context)) {
			this.addPage(context, page);
		}

		return routeInstalled;
	}

	/**
	 * Flushes pending responses for `context`, detaches its listeners, and waits
	 * up to `timeoutMs` for in-flight captures and route cleanup to settle
	 * before Playwright closes the context and its pages.
	 */
	async flushAndDetachContext(
		context: BrowserContext,
		timeoutMs: number = PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS,
	): Promise<void> {
		const unroute = this.detachContext(context, { contextClosed: false });
		const pending: Promise<void>[] = [...this.inFlightCaptures];
		if (unroute) {
			pending.push(unroute);
		}
		if (pending.length > 0) {
			await waitForSettledWithTimeout(pending, timeoutMs);
		}
	}

	/**
	 * Stops capturing across all remaining contexts and waits up to `timeoutMs`
	 * for in-flight network captures and route cleanup to finish before fixture
	 * spans are flushed.
	 */
	async stop(
		timeoutMs: number = PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS,
	): Promise<void> {
		this.stopped = true;
		const unroutes: Promise<void>[] = [];
		for (const context of Array.from(this.contexts.keys())) {
			const unroute = this.detachContext(context, { contextClosed: false });
			if (unroute) {
				unroutes.push(unroute);
			}
		}
		const pending: Promise<void>[] = [...this.inFlightCaptures, ...unroutes];
		if (pending.length > 0) {
			await waitForSettledWithTimeout(pending, timeoutMs);
		}
		this.unresolvedRootRequests.clear();
	}

	private addPage(context: BrowserContext, page: Page): void {
		if (
			this.stopped ||
			this.pages.has(page) ||
			(typeof page.isClosed === "function" && page.isClosed())
		) {
			return;
		}

		this.browserPageTracker.registerPage(page, context);
		this.reconcileUnresolvedRootRequests();

		const onClose = () => {
			this.detachPage(page, { flushPendingRequests: true });
		};
		// Kept alongside context.on("console") for older Playwright versions where
		// BrowserContext does not emit "console" and for service worker console
		// messages that Playwright dispatches to matching pages.
		const onConsole = (message: ConsoleMessage) => {
			this.recordConsoleMessage(page, message);
		};
		const onPageError = (error: Error) => {
			this.recordPageError(page, error);
		};
		const onFrameNavigated = (frame: Frame) => {
			if (frame === page.mainFrame()) {
				this.browserPageTracker.handleFrameNavigated(page, frame.url());
				this.reconcileUnresolvedRootRequests();
			}
		};

		page.on("close", onClose);
		page.on("console", onConsole);
		page.on("pageerror", onPageError);
		page.on("framenavigated", onFrameNavigated);

		this.pages.set(page, {
			context,
			onClose,
			onConsole,
			onPageError,
			onFrameNavigated,
		});
	}

	private detachPage(
		page: Page,
		options: { flushPendingRequests: boolean },
	): void {
		const tracked = this.pages.get(page);
		if (!tracked) {
			return;
		}
		this.pages.delete(page);

		page.off("close", tracked.onClose);
		page.off("console", tracked.onConsole);
		page.off("pageerror", tracked.onPageError);
		page.off("framenavigated", tracked.onFrameNavigated);

		if (options.flushPendingRequests) {
			const contextState = this.contexts.get(tracked.context);
			if (contextState) {
				for (const [request, response] of contextState.pendingRequests) {
					if (pageForRequest(request) === page) {
						contextState.pendingRequests.delete(request);
						this.capture(request, response);
					}
				}
			}
		}

		this.browserPageTracker.unregisterPage(page);
	}

	private detachContext(
		context: BrowserContext,
		options: { contextClosed: boolean },
	): Promise<void> | undefined {
		const tracked = this.contexts.get(context);
		if (!tracked) {
			return undefined;
		}
		this.contexts.delete(context);

		context.off("request", tracked.onRequest);
		context.off("response", tracked.onResponse);
		context.off("requestfinished", tracked.onRequestCompleted);
		context.off("requestfailed", tracked.onRequestCompleted);
		context.off("console", tracked.onConsole);
		context.off("weberror", tracked.onWebError);
		context.off("page", tracked.onPage);
		context.off("close", tracked.onClose);

		let unroute: Promise<void> | undefined;
		if (
			!options.contextClosed &&
			tracked.routeHandler &&
			typeof context.unroute === "function"
		) {
			try {
				unroute = Promise.resolve(context.unroute("**", tracked.routeHandler))
					.then(() => {})
					.catch(() => {
						// Context may already be closing.
					});
			} catch {
				// Ignore synchronous errors from mock or closed contexts.
			}
		}

		for (const [request, response] of tracked.pendingRequests) {
			tracked.pendingRequests.delete(request);
			this.capture(request, response);
		}

		for (const [page, pageState] of Array.from(this.pages.entries())) {
			if (pageState.context === context) {
				this.detachPage(page, { flushPendingRequests: false });
			}
		}

		return unroute;
	}

	private capture(request: Request, response: Response): void {
		if (this.unresolvedRootRequests.has(request)) {
			this.tryReconcileRootRequest(request);
		}

		const pending = fixtureCaptureRequestResponse({
			request,
			response,
			traceContext: this.traceContext,
		})
			.then((span) => {
				if (span && this.unresolvedRootRequests.has(request)) {
					this.unresolvedRootRequests.set(request, span);
					this.tryReconcileRootRequest(request);
				}
			})
			.catch(() => {
				// Capture can race with page teardown; never fail the test on it.
			})
			.finally(() => {
				this.inFlightCaptures.delete(pending);
			});
		this.inFlightCaptures.add(pending);
	}

	private reconcileUnresolvedRootRequests(): void {
		for (const request of Array.from(this.unresolvedRootRequests.keys())) {
			this.tryReconcileRootRequest(request);
		}
	}

	private tryReconcileRootRequest(request: Request): void {
		const requestContext = this.traceContext.requestContexts.get(request);
		if (!requestContext || requestContext.routeAssociation !== "root") {
			this.unresolvedRootRequests.delete(request);
			return;
		}

		const startTimeMs = safeRequestStartTimeMs(request);
		const resolved = this.browserPageTracker.reconcileRootRequest(
			request,
			startTimeMs,
		);
		if (!resolved) {
			return;
		}

		requestContext.parentSpanId = resolved.spanId;
		requestContext.routeAssociation = resolved.routeAssociation;
		if (resolved.pageId) {
			requestContext.pageId = resolved.pageId;
		}
		if (resolved.contextId) {
			requestContext.contextId ??= resolved.contextId;
		}

		const emittedSpan = this.unresolvedRootRequests.get(request);
		if (emittedSpan) {
			emittedSpan.parentSpanId = resolved.spanId;
			emittedSpan.attributes["browser.request.route_association"] =
				resolved.routeAssociation;
			if (resolved.pageId) {
				emittedSpan.attributes[ATTR_BROWSER_PAGE_ID] = resolved.pageId;
			}
			if (
				resolved.contextId &&
				!emittedSpan.attributes[ATTR_BROWSER_CONTEXT_ID]
			) {
				emittedSpan.attributes[ATTR_BROWSER_CONTEXT_ID] = resolved.contextId;
			}
		}
		this.unresolvedRootRequests.delete(request);
	}

	private recordConsoleMessage(page: Page, message: ConsoleMessage): void {
		if (typeof message === "object" && message !== null) {
			let seen = this.seenConsoleMessages.get(page);
			if (!seen) {
				seen = new WeakSet<ConsoleMessage>();
				this.seenConsoleMessages.set(page, seen);
			}
			if (seen.has(message)) {
				return;
			}
			seen.add(message);
		}
		this.browserPageTracker.recordConsoleMessage(page, message);
	}

	private recordPageError(page: Page, error: Error): void {
		if (typeof error === "object" && error !== null) {
			let seen = this.seenPageErrors.get(page);
			if (!seen) {
				seen = new WeakSet<Error>();
				this.seenPageErrors.set(page, seen);
			}
			if (seen.has(error)) {
				return;
			}
			seen.add(error);
		}
		this.browserPageTracker.recordPageError(page, error);
	}
}

function safeRequestStartTimeMs(request: Request): number | undefined {
	try {
		return typeof request.timing === "function"
			? request.timing().startTime
			: undefined;
	} catch {
		return undefined;
	}
}

function safeContextPages(context: BrowserContext): Page[] {
	try {
		return typeof context.pages === "function" ? context.pages() : [];
	} catch {
		return [];
	}
}

function safeConsoleMessagePage(message: ConsoleMessage): Page | null {
	try {
		return typeof message.page === "function" ? message.page() : null;
	} catch {
		return null;
	}
}

function safeWebErrorPage(webError: WebError): Page | null {
	try {
		return typeof webError.page === "function" ? webError.page() : null;
	} catch {
		return null;
	}
}
