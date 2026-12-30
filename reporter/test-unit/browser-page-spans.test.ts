import { readFileSync } from "node:fs";
import path from "node:path";
import type {
	ConsoleMessage,
	Page,
	Request,
	Response,
	Route,
	TestInfo,
} from "@playwright/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	BrowserPageTracker,
	shouldCreateSameDocumentPageSpan,
} from "../src/fixture/browser-page-tracker";
import {
	propagateRouteTraceHeaders,
	storeRequestTraceContext,
} from "../src/fixture/network-propagator";
import { fixtureCaptureRequestResponse } from "../src/fixture/request-response-capture";
import {
	FIXTURE_SPANS_ATTACHMENT_NAME,
	flushFixtureSpans,
	type TestTraceContext,
} from "../src/fixture/trace-context";
import { resolvePlaywrightOpentelemetryConfig } from "../src/shared/config";
import {
	FIXTURE_SPANS_HANDOFF_FILE,
	fixtureHandoffDir,
} from "../src/shared/fixture-handoff";
import { generateSpanId, generateTraceId } from "../src/shared/otel";
import { temporaryOutputDir } from "./reporter-harness";

describe("fixture browser span hierarchy", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		delete process.env.PLAYWRIGHT_TRACE_API_ENDPOINT;
		delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
	});

	it("parents document page spans to the root test span", () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const page = createPage("about:blank");
		tracker.registerPage(page);

		tracker.startDocumentNavigation(
			createRequest({
				page,
				url: "https://example.com/products",
				isNavigationRequest: true,
			}),
		);

		expect(traceContext.spans).toEqual([
			expect.objectContaining({
				name: "browser.page",
				parentSpanId: traceContext.rootSpanId,
				attributes: expect.objectContaining({
					"browser.resource.type": "page",
					"browser.page.navigation.type": "document",
					"browser.page.id": "page-0",
					"url.full": "https://example.com/products",
				}),
			}),
		]);
	});

	it("creates same-document route spans under the active page span", () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const page = createPage("about:blank");
		tracker.registerPage(page);
		tracker.startDocumentNavigation(
			createRequest({
				page,
				url: "https://example.com/products",
				isNavigationRequest: true,
			}),
		);
		const pageSpan = traceContext.spans[0];

		tracker.handleFrameNavigated(page, "https://example.com/products/123");

		expect(traceContext.spans[1]).toEqual(
			expect.objectContaining({
				name: "browser.route",
				parentSpanId: pageSpan?.spanId,
				attributes: expect.objectContaining({
					"browser.resource.type": "route",
					"browser.page.navigation.type": "same-document",
					"browser.page.id": "page-0",
					"browser.document.url": "https://example.com/products",
					"browser.route.previous_url": "https://example.com/products",
					"url.full": "https://example.com/products/123",
				}),
			}),
		);
	});

	it("indexes documents per page and routes per document", () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const page = createPage("about:blank");
		const otherPage = createPage("about:blank");
		tracker.registerPage(page);
		tracker.registerPage(otherPage);
		const navigate = (target: Page) =>
			tracker.startDocumentNavigation(
				createRequest({
					page: target,
					url: "https://example.com/products",
					isNavigationRequest: true,
				}),
			);
		navigate(page);
		tracker.handleFrameNavigated(page, "https://example.com/products");
		tracker.handleFrameNavigated(page, "https://example.com/products#details");
		tracker.handleFrameNavigated(page, "https://example.com/products/1");
		navigate(otherPage);
		tracker.handleFrameNavigated(otherPage, "https://example.com/products/2");
		tracker.handleFrameNavigated(page, "https://example.com/products/2");
		navigate(page);
		tracker.handleFrameNavigated(page, "https://example.com/products/3");
		expect(
			traceContext.spans.map(({ attributes }) => [
				attributes["browser.page.id"],
				attributes["browser.page.navigation.index"],
				attributes["browser.route.navigation.index"],
			]),
		).toEqual([
			["page-0", 0, undefined],
			["page-0", undefined, 0],
			["page-1", 0, undefined],
			["page-1", undefined, 0],
			["page-0", undefined, 1],
			["page-0", 1, undefined],
			["page-0", undefined, 0],
		]);
	});

	it("parents network spans to active route, active page, or root", async () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const page = createPage("about:blank");
		tracker.registerPage(page);
		tracker.startDocumentNavigation(
			createRequest({
				page,
				url: "https://example.com/products",
				isNavigationRequest: true,
			}),
		);

		await captureNetworkRequest(
			traceContext,
			tracker,
			page,
			"active-page.json",
		);
		tracker.handleFrameNavigated(page, "https://example.com/products/123");
		await captureNetworkRequest(
			traceContext,
			tracker,
			page,
			"active-route.json",
		);
		await captureNetworkRequest(traceContext, tracker, undefined, "root.json");

		const httpSpans = traceContext.spans.filter(
			(span) => span.name === "HTTP GET",
		);
		expect(httpSpans.map((span) => span.attributes)).toEqual([
			expect.objectContaining({
				"browser.request.route_association": "active-page",
			}),
			expect.objectContaining({
				"browser.request.route_association": "active-route",
			}),
			expect.objectContaining({
				"browser.request.route_association": "root",
			}),
		]);
		expect(httpSpans[0]?.parentSpanId).toBe(traceContext.spans[0]?.spanId);
		expect(httpSpans[1]?.parentSpanId).toBe(traceContext.spans[2]?.spanId);
		expect(httpSpans[2]?.parentSpanId).toBe(traceContext.rootSpanId);
	});

	it("records console messages as log events on the active browser span", () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const page = createPage("about:blank");
		tracker.registerPage(page);
		tracker.startDocumentNavigation(
			createRequest({
				page,
				url: "https://example.com/products",
				isNavigationRequest: true,
			}),
		);

		tracker.recordConsoleMessage(
			page,
			createConsoleMessage({
				type: "warning",
				text: "Slow checkout render",
				url: "https://example.com/app.js",
				line: 12,
			}),
			new Date("2025-11-06T10:00:00.050Z"),
		);

		expect(traceContext.spans[0]?.events).toEqual([
			expect.objectContaining({
				name: "log",
				time: new Date("2025-11-06T10:00:00.050Z"),
				attributes: expect.objectContaining({
					message: "Slow checkout render",
					"browser.console.type": "warning",
					"severity.text": "WARN",
					"code.file.path": "https://example.com/app.js",
					"code.line.number": 13,
				}),
			}),
		]);
	});

	it("records page errors as exception events on the active route span", () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const page = createPage("about:blank");
		tracker.registerPage(page);
		tracker.startDocumentNavigation(
			createRequest({
				page,
				url: "https://example.com/products",
				isNavigationRequest: true,
			}),
		);
		tracker.handleFrameNavigated(page, "https://example.com/products/123");
		const error = new TypeError("Cannot read properties of undefined");
		error.stack =
			"TypeError: Cannot read properties of undefined\n    at app.js:1:2";

		tracker.recordPageError(page, error, new Date("2025-11-06T10:00:00.075Z"));

		expect(traceContext.spans[1]?.events).toEqual([
			expect.objectContaining({
				name: "exception",
				time: new Date("2025-11-06T10:00:00.075Z"),
				attributes: expect.objectContaining({
					"exception.type": "TypeError",
					"exception.message": "Cannot read properties of undefined",
					"exception.stacktrace": error.stack,
				}),
			}),
		]);
		expect(traceContext.spans[1]?.status).toEqual({ code: 0 });
	});

	it("flushes fixture spans directly when Playwright trace retention would keep the trace", async () => {
		const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
		global.fetch = fetchMock;
		const traceContext = createTraceContext();
		traceContext.addSpan({
			traceId: traceContext.traceId,
			spanId: generateSpanId(),
			parentSpanId: traceContext.rootSpanId,
			name: "browser.page",
			startTime: new Date("2025-11-06T10:00:00.000Z"),
			endTime: new Date("2025-11-06T10:00:01.000Z"),
			attributes: { "browser.resource.type": "page" },
			events: [],
			status: { code: 0 },
			serviceName: "playwright-browser",
		});
		const attach = vi.fn<TestInfo["attach"]>(async () => {});
		const testInfo = createFlushTestInfo({ attach });

		await flushFixtureSpans(
			traceContext,
			resolvePlaywrightOpentelemetryConfig({
				playwrightTraceApiEndpoint: { url: "https://traces.example.com" },
			}),
			{ trace: "on", testInfo },
		);

		expect(attach).not.toHaveBeenCalled();
		expect(fetchMock).toHaveBeenCalledWith(
			"https://traces.example.com/v1/traces",
			expect.objectContaining({ method: "POST" }),
		);
		const body = JSON.parse(fetchMock.mock.calls[0][1].body);
		expect(body.resourceSpans[0].scopeSpans[0].spans[0]).toEqual(
			expect.objectContaining({
				traceId: traceContext.traceId,
				name: "browser.page",
			}),
		);
	});

	it("warns instead of failing the test when exporting fixture spans keeps failing", async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: false,
			status: 503,
			statusText: "Service Unavailable",
			text: async () => "storage busy",
		});
		global.fetch = fetchMock;
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const traceContext = createTraceContext();
		traceContext.addSpan({
			traceId: traceContext.traceId,
			spanId: generateSpanId(),
			parentSpanId: traceContext.rootSpanId,
			name: "browser.page",
			startTime: new Date("2025-11-06T10:00:00.000Z"),
			endTime: new Date("2025-11-06T10:00:01.000Z"),
			attributes: { "browser.resource.type": "page" },
			events: [],
			status: { code: 0 },
			serviceName: "playwright-browser",
		});

		await flushFixtureSpans(
			traceContext,
			resolvePlaywrightOpentelemetryConfig({
				playwrightTraceApiEndpoint: { url: "https://traces.example.com" },
			}),
			{
				trace: "on",
				testInfo: createFlushTestInfo({ attach: vi.fn(async () => {}) }),
			},
		);

		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("Failed to send spans: 503 Service Unavailable"),
		);

		warn.mockRestore();
	});

	it.each([
		{ handoff: "leaves them for the reporter", attachFixtureData: false },
		{ handoff: "attaches them", attachFixtureData: true },
	])(
		"$handoff when trace ZIP storage needs the fixture spans",
		async ({ attachFixtureData }) => {
			const traceContext = createTraceContext();
			const spanStartTime = new Date("2025-11-06T10:00:00.000Z");
			traceContext.addSpan({
				traceId: traceContext.traceId,
				spanId: generateSpanId(),
				parentSpanId: traceContext.rootSpanId,
				name: "browser.page",
				startTime: spanStartTime,
				endTime: new Date("2025-11-06T10:00:01.000Z"),
				attributes: { "browser.resource.type": "page" },
				events: [],
				status: { code: 0 },
				serviceName: "playwright-browser",
			});
			const attach = vi.fn<TestInfo["attach"]>(async () => {});
			const testInfo = createFlushTestInfo({ attach });

			await flushFixtureSpans(
				traceContext,
				resolvePlaywrightOpentelemetryConfig({
					storeTraceZip: true,
					attachFixtureData,
				}),
				{ trace: "on", testInfo },
			);

			const handoffFile = path.join(
				fixtureHandoffDir(
					testInfo.project.outputDir,
					testInfo.testId,
					testInfo.retry,
				),
				FIXTURE_SPANS_HANDOFF_FILE,
			);
			let handedOff: string;
			if (attachFixtureData) {
				expect(attach).toHaveBeenCalledWith(FIXTURE_SPANS_ATTACHMENT_NAME, {
					body: expect.any(String),
					contentType: "application/json",
				});
				expect(() => readFileSync(handoffFile)).toThrow();
				handedOff = attach.mock.calls[0]?.[1]?.body as string;
			} else {
				expect(attach).not.toHaveBeenCalled();
				handedOff = readFileSync(handoffFile, "utf8");
			}
			expect(JSON.parse(handedOff).spans).toEqual([
				expect.objectContaining({
					traceId: traceContext.traceId,
					name: "browser.page",
					startTime: spanStartTime.toISOString(),
					events: [],
					serviceName: "playwright-browser",
				}),
			]);
		},
	);

	it("does not flush fixture spans when Playwright trace retention would discard the trace", async () => {
		const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
		global.fetch = fetchMock;
		const traceContext = createTraceContext();
		traceContext.addSpan({
			traceId: traceContext.traceId,
			spanId: generateSpanId(),
			parentSpanId: traceContext.rootSpanId,
			name: "browser.page",
			startTime: new Date("2025-11-06T10:00:00.000Z"),
			endTime: new Date("2025-11-06T10:00:01.000Z"),
			attributes: { "browser.resource.type": "page" },
			events: [],
			status: { code: 0 },
			serviceName: "playwright-browser",
		});
		const attach = vi.fn<TestInfo["attach"]>(async () => {});
		const testInfo = createFlushTestInfo({ attach });

		await flushFixtureSpans(
			traceContext,
			resolvePlaywrightOpentelemetryConfig({
				playwrightTraceApiEndpoint: { url: "https://traces.example.com" },
				storeTraceZip: true,
			}),
			{ trace: "retain-on-failure", testInfo },
		);

		expect(fetchMock).not.toHaveBeenCalled();
		expect(attach).not.toHaveBeenCalled();
	});

	it("uses destination-specific trace overrides when flushing fixture spans", async () => {
		const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
		global.fetch = fetchMock;
		const traceContext = createTraceContext();
		traceContext.addSpan({
			traceId: traceContext.traceId,
			spanId: generateSpanId(),
			parentSpanId: traceContext.rootSpanId,
			name: "browser.page",
			startTime: new Date("2025-11-06T10:00:00.000Z"),
			endTime: new Date("2025-11-06T10:00:01.000Z"),
			attributes: { "browser.resource.type": "page" },
			events: [],
			status: { code: 0 },
			serviceName: "playwright-browser",
		});
		const attach = vi.fn<TestInfo["attach"]>(async () => {});
		const testInfo = createFlushTestInfo({ attach });

		await flushFixtureSpans(
			traceContext,
			resolvePlaywrightOpentelemetryConfig({
				trace: "retain-on-failure",
				otlpEndpoint: { url: "https://inherited.example.com/v1/traces" },
				playwrightTraceApiEndpoint: {
					url: "https://kept.example.com",
					trace: "on",
				},
				storeTraceZip: true,
			}),
			{ trace: "on", testInfo },
		);

		expect(attach).not.toHaveBeenCalled();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock).toHaveBeenCalledWith(
			"https://kept.example.com/v1/traces",
			expect.objectContaining({ method: "POST" }),
		);
	});

	it("does not create a same-document route for hash-only scroll updates", () => {
		expect(
			shouldCreateSameDocumentPageSpan(
				"https://example.com/docs#getting-started",
				"https://example.com/docs#api",
				"https://example.com/docs#getting-started",
			),
		).toBe(false);
	});

	it("finishes document spans started before registerPage was called", () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const page = createPage("about:blank");

		tracker.startDocumentNavigation(
			createRequest({
				page,
				url: "https://example.com/popup",
				isNavigationRequest: true,
			}),
		);

		const endTime = new Date(traceContext.spans[0].startTime.getTime() + 1_000);
		tracker.finishAll(endTime);

		expect(traceContext.spans[0].endTime).toEqual(endTime);
	});

	it("starts a document span when a popup is registered already navigated or commits via framenavigated", () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);

		// Case 1: popup already navigated when context.on("page") fires
		const navigatedPopup = createPage("https://example.com/popup-a");
		tracker.registerPage(navigatedPopup);

		// Case 2: popup still at about:blank when registered, then commits via framenavigated
		const pendingPopup = createPage("about:blank");
		tracker.registerPage(pendingPopup);
		tracker.handleFrameNavigated(pendingPopup, "https://example.com/popup-b");

		expect(traceContext.spans).toEqual([
			expect.objectContaining({
				name: "browser.page",
				attributes: expect.objectContaining({
					"browser.page.id": "page-0",
					"url.full": "https://example.com/popup-a",
				}),
			}),
			expect.objectContaining({
				name: "browser.page",
				attributes: expect.objectContaining({
					"browser.page.id": "page-1",
					"url.full": "https://example.com/popup-b",
				}),
			}),
		]);
	});

	it("lazily starts a browser.page span when console or pageerror fires on an about:blank page", () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const page = createPage("about:blank");
		tracker.registerPage(page);

		const time = new Date("2025-11-06T10:00:00.050Z");
		tracker.recordConsoleMessage(
			page,
			createConsoleMessage({
				type: "error",
				text: "about:blank console error",
			}),
			time,
		);
		tracker.recordPageError(page, new Error("about:blank boom"), time);

		expect(traceContext.spans).toHaveLength(1);
		expect(traceContext.spans[0]).toEqual(
			expect.objectContaining({
				name: "browser.page",
				attributes: expect.objectContaining({
					"browser.page.id": "page-0",
					"url.full": "about:blank",
				}),
			}),
		);
		expect(traceContext.spans[0].events).toHaveLength(2);
	});

	it("replaces a lazy about:blank document span when a non-network data: navigation commits", () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const page = createPage("about:blank");
		tracker.registerPage(page);

		const t0 = new Date("2025-11-06T10:00:00.050Z");
		tracker.recordConsoleMessage(
			page,
			createConsoleMessage({ type: "log", text: "blank log" }),
			t0,
		);

		tracker.handleFrameNavigated(page, "data:text/html,<h1>Hello</h1>");
		tracker.recordConsoleMessage(
			page,
			createConsoleMessage({ type: "error", text: "data log" }),
			new Date("2025-11-06T10:00:00.150Z"),
		);

		expect(traceContext.spans).toHaveLength(2);
		expect(traceContext.spans[0]).toEqual(
			expect.objectContaining({
				name: "browser.page",
				attributes: expect.objectContaining({
					"url.full": "about:blank",
				}),
			}),
		);
		expect(traceContext.spans[0].events).toHaveLength(1);
		expect(traceContext.spans[1]).toEqual(
			expect.objectContaining({
				name: "browser.page",
				attributes: expect.objectContaining({
					"url.full": "data:text/html,<h1>Hello</h1>",
				}),
			}),
		);
		expect(traceContext.spans[1].events).toHaveLength(1);
	});

	it("does not resurrect a browser.page span for an unregistered or closed page", () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const page = createPage("about:blank");
		tracker.registerPage(page);
		tracker.unregisterPage(page);

		tracker.recordConsoleMessage(
			page,
			createConsoleMessage({ type: "error", text: "late after close" }),
		);
		tracker.recordPageError(page, new Error("late error after close"));

		expect(traceContext.spans).toHaveLength(0);
	});

	it("assigns per-test browser.context.id across contexts and stamps it on page, route, and HTTP spans", async () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const ctx0 = {
			_guid: "browser-context@0",
		} as unknown as import("@playwright/test").BrowserContext;
		const ctx1 = {
			_guid: "browser-context@1",
		} as unknown as import("@playwright/test").BrowserContext;
		const ownerTab1 = createPageWithContext("about:blank", ctx0, "page@0");
		const ownerTab2 = createPageWithContext("about:blank", ctx0, "page@1");
		const memberPage = createPageWithContext("about:blank", ctx1, "page@2");

		expect(tracker.registerContext(ctx0)).toBe("ctx-0");
		expect(tracker.registerContext(ctx0)).toBe("ctx-0");
		expect(tracker.registerContext(ctx1)).toBe("ctx-1");

		tracker.registerPage(ownerTab1, ctx0);
		tracker.registerPage(ownerTab2, ctx0);
		tracker.registerPage(memberPage, ctx1);

		expect(tracker.contextIdForGuid("browser-context@0")).toBe("ctx-0");
		expect(tracker.contextIdForGuid("browser-context@1")).toBe("ctx-1");
		expect(tracker.pageIdForGuid("page@0")).toBe("page-0");
		expect(tracker.pageIdForGuid("page@1")).toBe("page-1");
		expect(tracker.pageIdForGuid("page@2")).toBe("page-2");
		expect(tracker.contextIdForPageGuid("page@1")).toBe("ctx-0");
		expect(tracker.contextIdForPageGuid("page@2")).toBe("ctx-1");

		for (const [page, url] of [
			[ownerTab1, "https://example.com/owner-1"],
			[ownerTab2, "https://example.com/owner-2"],
			[memberPage, "https://example.com/member"],
		] as const) {
			tracker.startDocumentNavigation(
				createRequest({ page, url, isNavigationRequest: true }),
			);
		}
		tracker.handleFrameNavigated(ownerTab2, "https://example.com/owner-2/edit");
		await captureNetworkRequest(
			traceContext,
			tracker,
			ownerTab2,
			"owner-api.json",
		);
		await captureNetworkRequest(
			traceContext,
			tracker,
			memberPage,
			"member-api.json",
		);

		const owner1Span = traceContext.spans.find(
			(span) => span.attributes["url.path"] === "/owner-1",
		);
		const owner2Span = traceContext.spans.find(
			(span) => span.attributes["url.path"] === "/owner-2",
		);
		const owner2RouteSpan = traceContext.spans.find(
			(span) => span.attributes["url.path"] === "/owner-2/edit",
		);
		const memberSpan = traceContext.spans.find(
			(span) => span.attributes["url.path"] === "/member",
		);
		const ownerHttpSpan = traceContext.spans.find(
			(span) => span.attributes["url.path"] === "/owner-api.json",
		);
		const memberHttpSpan = traceContext.spans.find(
			(span) => span.attributes["url.path"] === "/member-api.json",
		);

		expect(owner1Span?.attributes).toEqual(
			expect.objectContaining({
				"browser.context.id": "ctx-0",
				"browser.page.id": "page-0",
			}),
		);
		expect(owner2Span?.attributes).toEqual(
			expect.objectContaining({
				"browser.context.id": "ctx-0",
				"browser.page.id": "page-1",
			}),
		);
		expect(owner2RouteSpan?.attributes).toEqual(
			expect.objectContaining({
				"browser.context.id": "ctx-0",
				"browser.page.id": "page-1",
			}),
		);
		expect(memberSpan?.attributes).toEqual(
			expect.objectContaining({
				"browser.context.id": "ctx-1",
				"browser.page.id": "page-2",
			}),
		);
		expect(ownerHttpSpan?.attributes).toEqual(
			expect.objectContaining({
				"browser.context.id": "ctx-0",
				"browser.page.id": "page-1",
				"browser.request.route_association": "active-route",
			}),
		);
		expect(memberHttpSpan?.attributes).toEqual(
			expect.objectContaining({
				"browser.context.id": "ctx-1",
				"browser.page.id": "page-2",
				"browser.request.route_association": "active-page",
			}),
		);
	});

	it("backfills browser.context.id on an active page span when registerPage supplies the context later", () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const ctx = {} as import("@playwright/test").BrowserContext;
		const page = createPage("about:blank");

		tracker.startDocumentNavigation(
			createRequest({
				page,
				url: "https://example.com/early",
				isNavigationRequest: true,
			}),
		);
		expect(traceContext.spans[0].attributes).not.toHaveProperty(
			"browser.context.id",
		);

		tracker.registerPage(page, ctx);
		expect(traceContext.spans[0].attributes["browser.context.id"]).toBe(
			"ctx-0",
		);
	});
});

async function captureNetworkRequest(
	traceContext: TestTraceContext,
	tracker: BrowserPageTracker,
	page: Page | undefined,
	path: string,
): Promise<void> {
	const request = createRequest({
		page,
		url: `https://example.com/${path}`,
		isNavigationRequest: false,
	});
	const route = createRoute(request);
	const response = createResponse(request);
	const parent = tracker.getNetworkParent(request);

	const spanId = storeRequestTraceContext({
		request,
		traceContext,
		parentSpanId: parent.spanId,
		routeAssociation: parent.routeAssociation,
		pageId: parent.pageId,
		contextId: parent.contextId,
	});
	await propagateRouteTraceHeaders({
		route,
		request,
		traceId: traceContext.traceId,
		spanId,
	});
	await fixtureCaptureRequestResponse({ request, response, traceContext });
}

function createTraceContext(): TestTraceContext {
	return {
		traceId: generateTraceId(),
		rootSpanId: generateSpanId(),
		spans: [],
		requestContexts: new WeakMap(),
		addSpan(span) {
			this.spans.push(span);
		},
	};
}

function createFlushTestInfo({
	attach,
	status = "passed",
	expectedStatus = "passed",
	retry = 0,
}: {
	attach: TestInfo["attach"];
	status?: NonNullable<TestInfo["status"]>;
	expectedStatus?: TestInfo["expectedStatus"];
	retry?: number;
}) {
	return {
		attach,
		status,
		expectedStatus,
		retry,
		testId: "file-0-test-0",
		project: { outputDir: temporaryOutputDir() } as TestInfo["project"],
	};
}

function createPage(initialUrl: string): Page {
	const frame = {};
	const page = {
		url: () => initialUrl,
		mainFrame: () => frame,
	} as Page;
	(frame as { page: () => Page }).page = () => page;
	return page;
}

function createPageWithContext(
	initialUrl: string,
	context: import("@playwright/test").BrowserContext,
	guid?: string,
): Page {
	const frame = {};
	const page = {
		_guid: guid,
		url: () => initialUrl,
		context: () => context,
		mainFrame: () => frame,
	} as unknown as Page;
	(frame as { page: () => Page }).page = () => page;
	return page;
}

function createRequest(options: {
	page?: Page;
	url: string;
	isNavigationRequest: boolean;
}): Request {
	return {
		url: () => options.url,
		method: () => "GET",
		headers: () => ({}),
		resourceType: () => "other",
		isNavigationRequest: () => options.isNavigationRequest,
		frame: () => {
			if (!options.page) {
				throw new Error("No frame");
			}
			return options.page.mainFrame();
		},
		timing: () => ({
			startTime: new Date("2025-11-06T10:00:00.000Z").getTime(),
			domainLookupStart: -1,
			domainLookupEnd: -1,
			connectStart: -1,
			connectEnd: -1,
			secureConnectionStart: -1,
			requestStart: 0,
			responseStart: 10,
			responseEnd: 20,
		}),
	} as unknown as Request;
}

function createRoute(request: Request): Route {
	return {
		fallback: async () => {},
		request: () => request,
	} as unknown as Route;
}

function createResponse(request: Request): Response {
	return {
		status: () => 200,
		request: () => request,
		headerValue: async () => "application/json",
	} as unknown as Response;
}

function createConsoleMessage(options: {
	type: string;
	text: string;
	url?: string;
	line?: number;
}): ConsoleMessage {
	return {
		type: () => options.type,
		text: () => options.text,
		location: () => ({
			url: options.url ?? "",
			line: options.line ?? 0,
			column: 0,
			lineNumber: options.line ?? 0,
			columnNumber: 0,
		}),
	} as unknown as ConsoleMessage;
}
