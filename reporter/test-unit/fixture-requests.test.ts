import {
	type BrowserContext,
	type ConsoleMessage,
	type Frame,
	type Page,
	type Request,
	type Response,
	type Route,
	type WebError,
} from "@playwright/test";
import { describe, expect, it, vi } from "vitest";
import {
	BrowserContextCapture,
	PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS,
	waitForSettledWithTimeout,
} from "../src/fixture/browser-context-capture";
import { BrowserPageTracker } from "../src/fixture/browser-page-tracker";
import {
	propagateRouteTraceHeaders,
	storeRequestTraceContext,
} from "../src/fixture/network-propagator";
import {
	detectResourceType,
	fixtureCaptureRequestResponse,
	REQUEST_ALL_HEADERS_TIMEOUT_MS,
} from "../src/fixture/request-response-capture";
import type { TestTraceContext } from "../src/fixture/trace-context";
import { generateSpanId, generateTraceId } from "../src/shared/otel";

describe("fixture request/response capture", () => {
	it("skips requests without propagated in-memory context", async () => {
		const traceContext = createTraceContext();

		await fixtureCaptureRequestResponse({
			request: createRequest("https://example.com/fulfilled-by-user-route"),
			response: createResponse(200, { "content-type": "application/json" }),
			traceContext,
		});

		expect(traceContext.spans).toEqual([]);
	});

	it("builds HTTP client spans from stored request context", async () => {
		const traceContext = createTraceContext();
		const request = createRequest("https://api.example.com:443/users?q=1");
		traceContext.requestContexts.set(request, {
			traceId: traceContext.traceId,
			spanId: "2222222222222222",
			parentSpanId: traceContext.rootSpanId,
			routeAssociation: "active-page",
		});

		await fixtureCaptureRequestResponse({
			request,
			response: createResponse(404, {
				"content-type": "application/json",
			}),
			traceContext,
		});

		expect(traceContext.spans).toEqual([
			expect.objectContaining({
				traceId: traceContext.traceId,
				spanId: "2222222222222222",
				parentSpanId: traceContext.rootSpanId,
				name: "HTTP GET",
				kind: 3,
				status: { code: 2 },
				attributes: expect.objectContaining({
					"http.request.method": "GET",
					"http.response.status_code": 404,
					"server.address": "api.example.com",
					"server.port": 443,
					"url.full": "https://api.example.com:443/users?q=1",
					"url.path": "/users",
					"url.query": "q=1",
					"http.resource.type": "fetch",
					"browser.request.route_association": "active-page",
					"error.type": "404",
				}),
			}),
		]);
		expect(traceContext.spans[0].attributes).not.toHaveProperty(
			"http.response.header.cache-control",
		);
		expect(traceContext.spans[0].attributes).toHaveProperty(
			"http.response.header.content-type",
			["application/json"],
		);
	});

	it("captures allow-listed response headers as string arrays", async () => {
		const traceContext = createTraceContext();
		const request = createRequest("https://example.com/assets/app.js");
		traceContext.requestContexts.set(request, {
			traceId: traceContext.traceId,
			spanId: "2222222222222222",
			parentSpanId: traceContext.rootSpanId,
			routeAssociation: "active-page",
		});

		await fixtureCaptureRequestResponse({
			request,
			response: createResponse(200, {
				"cache-control": "public, max-age=31536000, immutable",
				"content-type": "text/javascript",
			}),
			traceContext,
		});

		expect(traceContext.spans[0].attributes).toEqual(
			expect.objectContaining({
				"http.response.header.cache-control": [
					"public, max-age=31536000, immutable",
				],
				"http.response.header.content-type": ["text/javascript"],
				"http.resource.type": "script",
			}),
		);
	});

	it("captures request headers that mark prefetches", async () => {
		const traceContext = createTraceContext();
		const request = createRequest("https://example.com/dashboard?_rsc=1", {
			accept: "*/*",
			"next-router-prefetch": "1",
			"sec-purpose": "prefetch;prerender",
			purpose: "prefetch",
		});
		traceContext.requestContexts.set(request, {
			traceId: traceContext.traceId,
			spanId: "2222222222222222",
			parentSpanId: traceContext.rootSpanId,
			routeAssociation: "active-page",
		});

		await fixtureCaptureRequestResponse({
			request,
			response: createResponse(200, { "content-type": "text/x-component" }),
			traceContext,
		});

		const { attributes } = traceContext.spans[0];
		expect(attributes).toEqual(
			expect.objectContaining({
				"http.request.header.next-router-prefetch": ["1"],
				"http.request.header.sec-purpose": ["prefetch;prerender"],
				"http.request.header.purpose": ["prefetch"],
			}),
		);
		expect(attributes).not.toHaveProperty("http.request.header.accept");
	});

	it("leaves out prefetch attributes for ordinary requests", async () => {
		const traceContext = createTraceContext();
		const request = createRequest("https://example.com/api/users", {
			accept: "application/json",
		});
		traceContext.requestContexts.set(request, {
			traceId: traceContext.traceId,
			spanId: "2222222222222222",
			parentSpanId: traceContext.rootSpanId,
			routeAssociation: "active-page",
		});

		await fixtureCaptureRequestResponse({
			request,
			response: createResponse(200, { "content-type": "application/json" }),
			traceContext,
		});

		expect(
			Object.keys(traceContext.spans[0].attributes).filter((name) =>
				name.startsWith("http.request.header."),
			),
		).toEqual([]);
	});

	it("still emits the span when reading response headers fails", async () => {
		const traceContext = createTraceContext();
		const request = createRequest("https://example.com/assets/app.js");
		traceContext.requestContexts.set(request, {
			traceId: traceContext.traceId,
			spanId: "2222222222222222",
			parentSpanId: traceContext.rootSpanId,
			routeAssociation: "active-page",
		});

		await fixtureCaptureRequestResponse({
			request,
			response: createResponse(200, new Error("page closed")),
			traceContext,
		});

		expect(traceContext.spans[0].attributes).toEqual({
			"http.request.method": "GET",
			"url.full": "https://example.com/assets/app.js",
			"url.path": "/assets/app.js",
			"server.address": "example.com",
			"server.port": 443,
			"http.response.status_code": 200,
			"http.resource.type": "script",
			"browser.request.route_association": "active-page",
		});
	});

	it.each([
		{
			name: "ping over text/plain",
			url: "https://example.com/analytics",
			method: "POST",
			resourceType: "ping",
			status: 200,
			headers: { "content-type": "text/plain" } as Record<string, string>,
			expected: "ping",
		},
		{
			name: "fetch with 204 and no Content-Type",
			url: "https://example.com/items/1",
			method: "DELETE",
			resourceType: "fetch",
			status: 204,
			headers: {} as Record<string, string>,
			expected: "fetch",
		},
		{
			name: "xhr with JSON",
			url: "https://example.com/legacy",
			method: "GET",
			resourceType: "xhr",
			status: 200,
			headers: { "content-type": "application/json" } as Record<string, string>,
			expected: "xhr",
		},
		{
			name: "other falls back to Content-Type",
			url: "https://example.com/bundle",
			method: "GET",
			resourceType: "other",
			status: 200,
			headers: { "content-type": "text/javascript" } as Record<string, string>,
			expected: "script",
		},
		{
			name: "other falls back to URL extension",
			url: "https://example.com/favicon.png",
			method: "GET",
			resourceType: "other",
			status: 200,
			headers: {} as Record<string, string>,
			expected: "image",
		},
	])(
		"resolves http.resource.type for $name",
		async ({ url, method, resourceType, status, headers, expected }) => {
			const traceContext = createTraceContext();
			const request = createRequest(url, {}, { method, resourceType });
			storeRequestTraceContext({
				request,
				traceContext,
				parentSpanId: traceContext.rootSpanId,
				routeAssociation: "active-page",
			});

			await fixtureCaptureRequestResponse({
				request,
				response: createResponse(status, headers),
				traceContext,
			});

			expect(traceContext.spans[0].attributes["http.resource.type"]).toBe(
				expected,
			);
		},
	);

	it("falls back endTime to responseStart and then startTime when responseEnd is unavailable", async () => {
		const traceContext = createTraceContext();
		const baseTime = new Date("2025-11-06T10:00:00.000Z").getTime();

		const unconsumedRequest = createRequest(
			"https://example.com/no-store",
			{},
			{
				timing: { startTime: baseTime, responseStart: 15, responseEnd: -1 },
			},
		);
		const noTimingRequest = createRequest(
			"https://example.com/no-timing",
			{},
			{
				timing: { startTime: baseTime, responseStart: -1, responseEnd: -1 },
			},
		);

		for (const request of [unconsumedRequest, noTimingRequest]) {
			storeRequestTraceContext({
				request,
				traceContext,
				parentSpanId: traceContext.rootSpanId,
				routeAssociation: "active-page",
			});
		}

		await fixtureCaptureRequestResponse({
			request: unconsumedRequest,
			response: createResponse(200, { "content-type": "application/json" }),
			traceContext,
		});
		await fixtureCaptureRequestResponse({
			request: noTimingRequest,
			response: createResponse(200, { "content-type": "application/json" }),
			traceContext,
		});

		expect(traceContext.spans[0].startTime.getTime()).toBe(baseTime);
		expect(traceContext.spans[0].endTime.getTime()).toBe(baseTime + 15);
		expect(traceContext.spans[1].startTime.getTime()).toBe(baseTime);
		expect(traceContext.spans[1].endTime.getTime()).toBe(baseTime);
	});

	it("propagates traceparent headers by default", async () => {
		const traceContext = createTraceContext();
		const request = createRequest("https://api.example.com/users", {
			accept: "application/json",
		});
		const route = createRoute();

		const spanId = storeRequestTraceContext({
			request,
			traceContext,
			parentSpanId: traceContext.rootSpanId,
			routeAssociation: "root",
		});
		await propagateRouteTraceHeaders({
			route,
			request,
			traceId: traceContext.traceId,
			spanId,
		});

		expect(route.fallbackOptions?.headers).toMatchObject({
			accept: "application/json",
			traceparent: expect.stringMatching(
				new RegExp(`^00-${traceContext.traceId}-[0-9a-f]{16}-01$`),
			),
		});
	});

	it("can disable traceparent propagation while still capturing request spans", async () => {
		const traceContext = createTraceContext();
		const request = createRequest("https://api.example.com/users");
		const route = createRoute();

		storeRequestTraceContext({
			request,
			traceContext,
			parentSpanId: traceContext.rootSpanId,
			routeAssociation: "root",
		});
		await route.fallback();
		await fixtureCaptureRequestResponse({
			request,
			response: createResponse(200, { "content-type": "application/json" }),
			traceContext,
		});

		expect(route.fallbackOptions).toBeUndefined();
		expect(traceContext.spans).toEqual([
			expect.objectContaining({
				traceId: traceContext.traceId,
				parentSpanId: traceContext.rootSpanId,
				name: "HTTP GET",
			}),
		]);
	});

	it("detects browser resource types from content-type and URL fallback", () => {
		expect(detectResourceType("text/html", "https://example.com")).toBe(
			"document",
		);
		expect(
			detectResourceType("text/javascript", "https://example.com/app"),
		).toBe("script");
		expect(
			detectResourceType("image/svg+xml", "https://example.com/icon"),
		).toBe("image");
		expect(detectResourceType(null, "https://example.com/app.wasm")).toBe(
			"script",
		);
		expect(
			detectResourceType("application/octet-stream", "https://x/a.png"),
		).toBe("image");
		expect(detectResourceType("application/unknown", "https://x/a.bin")).toBe(
			"other",
		);
	});
	it("reads response headers synchronously without calling response.allHeaders() and normalizes duplicate lines", async () => {
		const traceContext = createTraceContext();
		const request = createRequest(
			"https://example.com/assets/app.js",
			{},
			{
				method: "POST",
			},
		);
		const responseAllHeaders = vi.fn(async () => ({
			"content-type": "text/plain",
		}));
		traceContext.requestContexts.set(request, {
			traceId: traceContext.traceId,
			spanId: "2222222222222222",
			parentSpanId: traceContext.rootSpanId,
			routeAssociation: "active-page",
		});

		await fixtureCaptureRequestResponse({
			request,
			response: createResponse(
				200,
				{
					"content-type": "text/javascript",
					"cache-control": "public\nmax-age=31536000, immutable",
				},
				request,
				{ allHeaders: responseAllHeaders },
			),
			traceContext,
		});

		expect(responseAllHeaders).not.toHaveBeenCalled();
		expect(traceContext.spans[0].attributes).toEqual(
			expect.objectContaining({
				"http.response.header.content-type": ["text/javascript"],
				"http.response.header.cache-control": [
					"public, max-age=31536000, immutable",
				],
			}),
		);
	});

	it("skips request.allHeaders() for non-GET requests and when sec-purpose is already in request.headers()", async () => {
		const traceContext = createTraceContext();
		const postAllHeaders = vi.fn(async () => ({}));
		const postRequest = createRequest(
			"https://example.com/api/login",
			{ "next-router-prefetch": "1" },
			{ method: "POST", allHeaders: postAllHeaders },
		);
		const prefetchAllHeaders = vi.fn(async () => ({}));
		const prefetchRequest = createRequest(
			"https://example.com/link-prefetch",
			{ "sec-purpose": "prefetch" },
			{ method: "GET", allHeaders: prefetchAllHeaders },
		);

		for (const request of [postRequest, prefetchRequest]) {
			storeRequestTraceContext({
				request,
				traceContext,
				parentSpanId: traceContext.rootSpanId,
				routeAssociation: "active-page",
			});
		}

		await fixtureCaptureRequestResponse({
			request: postRequest,
			response: createResponse(200, { "content-type": "application/json" }),
			traceContext,
		});
		await fixtureCaptureRequestResponse({
			request: prefetchRequest,
			response: createResponse(200, { "content-type": "text/plain" }),
			traceContext,
		});

		expect(postAllHeaders).not.toHaveBeenCalled();
		expect(prefetchAllHeaders).not.toHaveBeenCalled();
		expect(traceContext.spans[0].attributes).toEqual(
			expect.objectContaining({
				"http.request.header.next-router-prefetch": ["1"],
			}),
		);
		expect(traceContext.spans[1].attributes).toEqual(
			expect.objectContaining({
				"http.request.header.sec-purpose": ["prefetch"],
			}),
		);
	});

	it("reads browser-added sec-purpose from request.allHeaders() on GET requests", async () => {
		const traceContext = createTraceContext();
		const allHeaders = vi.fn(async () => ({
			accept: "*/*",
			"sec-purpose": "prefetch",
		}));
		const request = createRequest(
			"https://example.com/link-prefetch",
			{ accept: "*/*" },
			{ method: "GET", allHeaders },
		);
		storeRequestTraceContext({
			request,
			traceContext,
			parentSpanId: traceContext.rootSpanId,
			routeAssociation: "active-page",
		});

		await fixtureCaptureRequestResponse({
			request,
			response: createResponse(200, { "content-type": "text/plain" }),
			traceContext,
		});

		expect(allHeaders).toHaveBeenCalledTimes(1);
		expect(traceContext.spans[0].attributes).toEqual(
			expect.objectContaining({
				"http.request.header.sec-purpose": ["prefetch"],
			}),
		);
	});

	it("falls back to request.headers() when request.allHeaders() times out and swallows late rejections", async () => {
		vi.useFakeTimers();
		const onUnhandledRejection = vi.fn();
		process.on("unhandledRejection", onUnhandledRejection);
		try {
			const traceContext = createTraceContext();
			const stalledHeaders = createDeferred<Record<string, string>>();
			const request = createRequest(
				"https://example.com/auth/callback",
				{ "next-router-prefetch": "1" },
				{ method: "GET", allHeaders: () => stalledHeaders.promise },
			);
			storeRequestTraceContext({
				request,
				traceContext,
				parentSpanId: traceContext.rootSpanId,
				routeAssociation: "active-page",
			});

			const capturePromise = fixtureCaptureRequestResponse({
				request,
				response: createResponse(302, {
					"content-type": "text/html",
					"cache-control": "no-store",
				}),
				traceContext,
			});

			await vi.advanceTimersByTimeAsync(REQUEST_ALL_HEADERS_TIMEOUT_MS);
			await capturePromise;

			expect(traceContext.spans).toHaveLength(1);
			expect(traceContext.spans[0].attributes).toEqual(
				expect.objectContaining({
					"http.response.status_code": 302,
					"http.response.header.cache-control": ["no-store"],
					"http.request.header.next-router-prefetch": ["1"],
				}),
			);

			// Simulate Playwright rejecting the orphaned allHeaders() RPC on page close.
			stalledHeaders.reject(
				new Error("Target page, context or browser has been closed"),
			);
			await Promise.resolve();
			await Promise.resolve();
			expect(onUnhandledRejection).not.toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", onUnhandledRejection);
			vi.useRealTimers();
		}
	});

	it("falls back to request.headers() when request.allHeaders() rejects", async () => {
		const traceContext = createTraceContext();
		const request = createRequest(
			"https://example.com/dashboard",
			{ "next-router-prefetch": "1" },
			{
				method: "GET",
				allHeaders: async () => {
					throw new Error("page closed");
				},
			},
		);
		storeRequestTraceContext({
			request,
			traceContext,
			parentSpanId: traceContext.rootSpanId,
			routeAssociation: "active-page",
		});

		await fixtureCaptureRequestResponse({
			request,
			response: createResponse(200, { "content-type": "text/html" }),
			traceContext,
		});

		expect(traceContext.spans[0].attributes).toEqual(
			expect.objectContaining({
				"http.request.header.next-router-prefetch": ["1"],
				"http.response.header.content-type": ["text/html"],
			}),
		);
	});
});

describe("browser context capture", () => {
	it("flushes pending responses and awaits in-flight captures on context teardown", async () => {
		const traceContext = createTraceContext();
		const browserPageTracker = createMockPageTracker();
		const capture = new BrowserContextCapture(
			traceContext,
			browserPageTracker,
			{ propagateTraceHeaders: false },
		);
		const context = createEventContext();
		await capture.addContext(context.context);

		const deferredRequestHeaders = createDeferred<Record<string, string>>();
		const request = createRequest(
			"https://example.com/api/no-store",
			{},
			{
				method: "GET",
				resourceType: "fetch",
				allHeaders: () => deferredRequestHeaders.promise,
				timing: {
					startTime: new Date("2025-11-06T10:00:00.000Z").getTime(),
					responseStart: 12,
					responseEnd: -1,
				},
			},
		);
		storeRequestTraceContext({
			request,
			traceContext,
			parentSpanId: traceContext.rootSpanId,
			routeAssociation: "active-page",
		});
		const response = createResponse(
			200,
			{
				"content-type": "application/json",
				"cache-control": "no-store",
			},
			request,
		);

		context.emit("response", response);
		// requestfinished never fires (unconsumed no-store body on final page)

		let teardownFinished = false;
		const teardownRun = capture
			.flushAndDetachContext(context.context, PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS)
			.then(() => {
				teardownFinished = true;
			});

		await Promise.resolve();
		await Promise.resolve();
		expect(teardownFinished).toBe(false);

		deferredRequestHeaders.resolve({
			"sec-purpose": "prefetch",
		});
		await teardownRun;

		expect(teardownFinished).toBe(true);
		expect(traceContext.spans).toHaveLength(1);
		expect(traceContext.spans[0]).toEqual(
			expect.objectContaining({
				name: "HTTP GET",
				attributes: expect.objectContaining({
					"url.path": "/api/no-store",
					"http.response.status_code": 200,
					"http.resource.type": "fetch",
					"http.response.header.cache-control": ["no-store"],
					"http.request.header.sec-purpose": ["prefetch"],
				}),
			}),
		);
	});

	it("does not deadlock teardown when a redirect request's allHeaders() never resolves", async () => {
		vi.useFakeTimers();
		try {
			const traceContext = createTraceContext();
			const browserPageTracker = createMockPageTracker();
			const capture = new BrowserContextCapture(
				traceContext,
				browserPageTracker,
				{ propagateTraceHeaders: false },
			);
			const context = createEventContext();
			await capture.addContext(context.context);

			const stalledHeaders = createDeferred<Record<string, string>>();
			const request = createRequest(
				"https://example.com/auth/redirect",
				{},
				{
					method: "GET",
					resourceType: "document",
					allHeaders: () => stalledHeaders.promise,
				},
			);
			storeRequestTraceContext({
				request,
				traceContext,
				parentSpanId: traceContext.rootSpanId,
				routeAssociation: "active-page",
			});
			const response = createResponse(
				302,
				{ "content-type": "text/html" },
				request,
			);

			context.emit("response", response);
			context.emit("requestfinished", request);

			let teardownFinished = false;
			const teardownRun = capture
				.flushAndDetachContext(
					context.context,
					PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS,
				)
				.then(() => {
					teardownFinished = true;
				});

			await vi.advanceTimersByTimeAsync(REQUEST_ALL_HEADERS_TIMEOUT_MS);
			await teardownRun;

			expect(teardownFinished).toBe(true);
			expect(traceContext.spans).toHaveLength(1);
			expect(traceContext.spans[0].attributes).toEqual(
				expect.objectContaining({
					"url.path": "/auth/redirect",
					"http.response.status_code": 302,
				}),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("detaches context and page listeners when tearing down", async () => {
		const traceContext = createTraceContext();
		const browserPageTracker = createMockPageTracker();
		const capture = new BrowserContextCapture(
			traceContext,
			browserPageTracker,
			{ propagateTraceHeaders: false },
		);
		const context = createEventContext();
		const page = createEventPage();
		await capture.addContext(context.context);
		context.emit("page", page.page);

		await capture.flushAndDetachContext(
			context.context,
			PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS,
		);

		const lateRequest = createRequest(
			"https://example.com/late",
			{},
			{ method: "POST" },
		);
		storeRequestTraceContext({
			request: lateRequest,
			traceContext,
			parentSpanId: traceContext.rootSpanId,
			routeAssociation: "active-page",
		});
		const lateResponse = createResponse(200, {}, lateRequest);

		context.emit("response", lateResponse);
		context.emit("requestfinished", lateRequest);
		page.emit("console", createConsoleMessage(page.page, "late console"));
		page.emit("pageerror", new Error("late error"));
		await Promise.resolve();

		expect(traceContext.spans).toHaveLength(0);
		expect(browserPageTracker.recordConsoleMessage).not.toHaveBeenCalled();
		expect(browserPageTracker.recordPageError).not.toHaveBeenCalled();
	});

	it("captures requests, console messages, page errors, and navigations across tabs and contexts without duplicating events", async () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const capture = new BrowserContextCapture(traceContext, tracker, {
			propagateTraceHeaders: false,
		});

		const mainContext = createEventContext();
		const secondContext = createEventContext();
		await capture.addContext(mainContext.context);
		await capture.addContext(secondContext.context);

		const tab1 = createEventPage("about:blank");
		const tab2 = createEventPage("about:blank");
		const otherContextPage = createEventPage("about:blank");
		mainContext.emit("page", tab1.page);
		mainContext.emit("page", tab2.page);
		secondContext.emit("page", otherContextPage.page);

		// Navigate each page so each gets its own browser.page span.
		for (const [ctx, target, url] of [
			[mainContext, tab1, "https://example.com/tab-1"],
			[mainContext, tab2, "https://example.com/tab-2"],
			[secondContext, otherContextPage, "https://example.com/context-2"],
		] as const) {
			const navReq = createRequest(
				url,
				{},
				{ method: "GET", isNavigationRequest: true, page: target.page },
			);
			const navRes = createResponse(
				200,
				{ "content-type": "text/html" },
				navReq,
			);
			ctx.emit("request", navReq);
			ctx.emit("response", navRes);
			ctx.emit("requestfinished", navReq);
		}

		// Failed 404 fetch in tab2 and in secondContext.
		for (const [ctx, target, url] of [
			[mainContext, tab2, "https://example.com/api/tab2-404"],
			[secondContext, otherContextPage, "https://example.com/api/ctx2-404"],
		] as const) {
			const apiReq = createRequest(
				url,
				{},
				{ method: "GET", resourceType: "fetch", page: target.page },
			);
			const apiRes = createResponse(
				404,
				{ "content-type": "application/json" },
				apiReq,
			);
			ctx.emit("request", apiReq);
			ctx.emit("response", apiRes);
			ctx.emit("requestfinished", apiReq);
		}

		// Console message emitted on both page and context (Playwright >= 1.56) -> recorded once.
		const sharedConsole = createConsoleMessage(tab2.page, "tab2 error");
		tab2.emit("console", sharedConsole);
		mainContext.emit("console", sharedConsole);

		// Early popup console emitted on context before page listener -> still recorded.
		const contextOnlyConsole = createConsoleMessage(
			otherContextPage.page,
			"early ctx2 console",
		);
		secondContext.emit("console", contextOnlyConsole);

		// Page error emitted on both context (weberror) and page (pageerror) -> recorded once.
		const sharedError = new Error("tab2 crash");
		mainContext.emit("weberror", createWebError(tab2.page, sharedError));
		tab2.emit("pageerror", sharedError);

		// Page-only error (e.g. older Playwright) -> still recorded.
		const pageOnlyError = new Error("ctx2 crash");
		otherContextPage.emit("pageerror", pageOnlyError);

		// SPA route navigation in tab2.
		tab2.emit("framenavigated", {
			...tab2.page.mainFrame(),
			url: () => "https://example.com/tab-2/details",
		});
		// Ensure frame === page.mainFrame() match works cleanly.
		const tab2MainFrame = tab2.page.mainFrame() as unknown as {
			url: () => string;
		};
		tab2MainFrame.url = () => "https://example.com/tab-2/details";
		tab2.emit("framenavigated", tab2.page.mainFrame());

		await capture.stop(PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS);
		tracker.finishAll();

		const tab2PageSpan = traceContext.spans.find(
			(span) =>
				span.name === "browser.page" &&
				span.attributes["url.path"] === "/tab-2",
		);
		const ctx2PageSpan = traceContext.spans.find(
			(span) =>
				span.name === "browser.page" &&
				span.attributes["url.path"] === "/context-2",
		);
		const tab2RouteSpan = traceContext.spans.find(
			(span) =>
				span.name === "browser.route" &&
				span.attributes["url.path"] === "/tab-2/details",
		);

		expect(tab2PageSpan).toBeDefined();
		expect(ctx2PageSpan).toBeDefined();
		expect(tab2RouteSpan?.parentSpanId).toBe(tab2PageSpan?.spanId);

		// Console and error events deduplicated to 1 each.
		expect(tab2PageSpan?.events).toHaveLength(2);
		expect(
			tab2PageSpan?.events.filter((event) => event.name === "log"),
		).toHaveLength(1);
		expect(
			tab2PageSpan?.events.filter((event) => event.name === "exception"),
		).toHaveLength(1);

		expect(ctx2PageSpan?.events).toHaveLength(2);
		expect(
			ctx2PageSpan?.events.filter((event) => event.name === "log"),
		).toHaveLength(1);
		expect(
			ctx2PageSpan?.events.filter((event) => event.name === "exception"),
		).toHaveLength(1);

		// 404 requests parented to their respective pages.
		const tab2ApiSpan = traceContext.spans.find(
			(span) => span.attributes["url.path"] === "/api/tab2-404",
		);
		const ctx2ApiSpan = traceContext.spans.find(
			(span) => span.attributes["url.path"] === "/api/ctx2-404",
		);
		expect(tab2ApiSpan).toEqual(
			expect.objectContaining({
				parentSpanId: tab2PageSpan?.spanId,
				status: { code: 2 },
				attributes: expect.objectContaining({
					"http.response.status_code": 404,
					"error.type": "404",
					"browser.context.id": "ctx-0",
					"browser.page.id": "page-1",
				}),
			}),
		);
		expect(ctx2ApiSpan).toEqual(
			expect.objectContaining({
				parentSpanId: ctx2PageSpan?.spanId,
				status: { code: 2 },
				attributes: expect.objectContaining({
					"http.response.status_code": 404,
					"error.type": "404",
					"browser.context.id": "ctx-1",
					"browser.page.id": "page-2",
				}),
			}),
		);
	});

	it("flushes only the closed tab's pending responses on page close and flushes context responses on context close", async () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const capture = new BrowserContextCapture(traceContext, tracker, {
			propagateTraceHeaders: false,
		});
		const context = createEventContext();
		const tab1 = createEventPage("about:blank");
		const tab2 = createEventPage("about:blank");
		await capture.addContext(context.context);
		context.emit("page", tab1.page);
		context.emit("page", tab2.page);

		const req1 = createRequest(
			"https://example.com/api/tab1-pending",
			{},
			{ method: "POST", page: tab1.page },
		);
		const req2 = createRequest(
			"https://example.com/api/tab2-pending",
			{},
			{ method: "POST", page: tab2.page },
		);
		context.emit("request", req1);
		context.emit("request", req2);
		context.emit("response", createResponse(200, {}, req1));
		context.emit("response", createResponse(200, {}, req2));

		// Closing tab2 should flush only req2.
		tab2.emit("close");
		await Promise.resolve();
		await Promise.resolve();

		expect(
			traceContext.spans.map((span) => span.attributes["url.path"]),
		).toEqual(["/api/tab2-pending"]);

		// Closing context should flush req1; stop() awaits in-flight captures.
		context.emit("close");
		await capture.stop(PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS);

		expect(
			traceContext.spans.map((span) => span.attributes["url.path"]),
		).toEqual(["/api/tab2-pending", "/api/tab1-pending"]);
	});

	it("swallows route installation errors when a context closes early", async () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const capture = new BrowserContextCapture(traceContext, tracker, {
			propagateTraceHeaders: true,
		});
		const context = createEventContext({
			route: () => Promise.reject(new Error("Target context closed")),
		});

		await expect(capture.addContext(context.context)).resolves.toBeUndefined();
		await capture.stop(PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS);
	});

	it("detaches listeners cleanly even if context.route throws synchronously", async () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const capture = new BrowserContextCapture(traceContext, tracker, {
			propagateTraceHeaders: true,
		});
		const context = createEventContext({
			route: () => {
				throw new Error("sync route error");
			},
		});

		await expect(capture.addContext(context.context)).resolves.toBeUndefined();
		await capture.stop(PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS);

		const lateRequest = createRequest(
			"https://example.com/late",
			{},
			{ method: "POST" },
		);
		context.emit("request", lateRequest);
		context.emit("response", createResponse(200, {}, lateRequest));
		context.emit("requestfinished", lateRequest);
		await Promise.resolve();

		expect(traceContext.spans).toHaveLength(0);
	});

	it("records a shared service worker console message on every matching tab while still deduplicating context+page delivery on one tab", async () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const capture = new BrowserContextCapture(traceContext, tracker, {
			propagateTraceHeaders: false,
		});
		const context = createEventContext();
		const tab1 = createEventPage("https://example.com/app/1");
		const tab2 = createEventPage("https://example.com/app/2");
		await capture.addContext(context.context);
		context.emit("page", tab1.page);
		context.emit("page", tab2.page);

		// Service worker message forwarded by Playwright as the same ConsoleMessage object to both tabs.
		const swMessage = {
			type: () => "error",
			text: () => "sw error",
			page: () => null,
			location: () => ({
				url: "https://example.com/sw.js",
				lineNumber: 3,
				columnNumber: 0,
			}),
		} as unknown as ConsoleMessage;

		tab1.emit("console", swMessage);
		tab2.emit("console", swMessage);
		context.emit("console", swMessage);

		await capture.stop(PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS);

		const tab1Span = traceContext.spans.find(
			(span) => span.attributes["url.path"] === "/app/1",
		);
		const tab2Span = traceContext.spans.find(
			(span) => span.attributes["url.path"] === "/app/2",
		);
		expect(tab1Span?.events).toHaveLength(1);
		expect(tab2Span?.events).toHaveLength(1);
	});

	it.each(["before-capture", "after-capture"] as const)(
		"reconciles a popup's initial document request with its browser.page span when page registration runs %s",
		async (order) => {
			const traceContext = createTraceContext();
			const tracker = new BrowserPageTracker(traceContext);
			const capture = new BrowserContextCapture(traceContext, tracker, {
				propagateTraceHeaders: false,
			});
			const context = createEventContext();
			await capture.addContext(context.context);

			const popup = createEventPage("https://example.com/popup");
			let frameReady = false;
			const requestStartMs = Date.now() - 500;
			const docReq = {
				...createRequest(
					"https://example.com/popup",
					{},
					{
						method: "GET",
						resourceType: "document",
						isNavigationRequest: true,
						timing: {
							startTime: requestStartMs,
							responseStart: 5,
							responseEnd: 10,
						},
					},
				),
				frame: () => {
					if (!frameReady) {
						throw new Error(
							"Frame for this navigation request is not available",
						);
					}
					return popup.page.mainFrame();
				},
			} as unknown as Request;
			const docRes = createResponse(
				200,
				{ "content-type": "text/html" },
				docReq,
			);

			// Request starts before Playwright exposes the popup page.
			context.emit("request", docReq);
			const initialSpanId = traceContext.requestContexts.get(docReq)?.spanId;
			expect(initialSpanId).toBeDefined();

			if (order === "before-capture") {
				frameReady = true;
				context.emit("page", popup.page);
				context.emit("response", docRes);
				context.emit("requestfinished", docReq);
			} else {
				context.emit("response", docRes);
				context.emit("requestfinished", docReq);
				await Promise.resolve();
				await Promise.resolve();
				frameReady = true;
				context.emit("page", popup.page);
			}

			await capture.stop(PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS);

			const popupPageSpan = traceContext.spans.find(
				(span) =>
					span.name === "browser.page" &&
					span.attributes["url.path"] === "/popup",
			);
			const docHttpSpan = traceContext.spans.find(
				(span) =>
					span.name === "HTTP GET" && span.attributes["url.path"] === "/popup",
			);

			expect(popupPageSpan).toBeDefined();
			expect(docHttpSpan).toBeDefined();
			expect(docHttpSpan?.spanId).toBe(initialSpanId);
			expect(docHttpSpan?.parentSpanId).toBe(popupPageSpan?.spanId);
			expect(docHttpSpan?.attributes["browser.request.route_association"]).toBe(
				"active-page",
			);
			expect(docHttpSpan?.attributes["browser.context.id"]).toBe("ctx-0");
			expect(docHttpSpan?.attributes["browser.page.id"]).toBe("page-0");
			expect(popupPageSpan?.attributes["browser.context.id"]).toBe("ctx-0");
			expect(popupPageSpan?.attributes["browser.page.id"]).toBe("page-0");
			expect(popupPageSpan!.startTime.getTime()).toBeLessThanOrEqual(
				requestStartMs,
			);
		},
	);

	it("keeps root attribution for requests from an already-known about:blank page instead of reparenting them to a later navigation", async () => {
		const traceContext = createTraceContext();
		const tracker = new BrowserPageTracker(traceContext);
		const capture = new BrowserContextCapture(traceContext, tracker, {
			propagateTraceHeaders: false,
		});
		const context = createEventContext();
		const page = createEventPage("about:blank");
		await capture.addContext(context.context);
		context.emit("page", page.page);

		// Sub-resource loaded on about:blank (e.g. via page.setContent) where page is already known.
		const blankImgReq = createRequest(
			"https://example.com/logo.png",
			{},
			{ method: "GET", resourceType: "image", page: page.page },
		);
		context.emit("request", blankImgReq);
		context.emit(
			"response",
			createResponse(200, { "content-type": "image/png" }, blankImgReq),
		);
		context.emit("requestfinished", blankImgReq);
		await Promise.resolve();
		await Promise.resolve();

		// Later navigation to /dashboard must not steal the earlier about:blank image request.
		const navReq = createRequest(
			"https://example.com/dashboard",
			{},
			{
				method: "GET",
				resourceType: "document",
				isNavigationRequest: true,
				page: page.page,
			},
		);
		context.emit("request", navReq);
		context.emit(
			"response",
			createResponse(200, { "content-type": "text/html" }, navReq),
		);
		context.emit("requestfinished", navReq);
		const mainFrame = page.page.mainFrame() as unknown as {
			url: () => string;
		};
		mainFrame.url = () => "https://example.com/dashboard";
		page.emit("framenavigated", page.page.mainFrame());

		await capture.stop(PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS);

		const imgSpan = traceContext.spans.find(
			(span) => span.attributes["url.path"] === "/logo.png",
		);
		expect(imgSpan?.parentSpanId).toBe(traceContext.rootSpanId);
		expect(imgSpan?.attributes["browser.request.route_association"]).toBe(
			"root",
		);
		expect(imgSpan?.attributes["browser.context.id"]).toBe("ctx-0");
		expect(imgSpan?.attributes["browser.page.id"]).toBe("page-0");
	});

	it("gives up waiting for stalled teardown work after PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS", async () => {
		vi.useFakeTimers();
		try {
			const neverResolves = new Promise<void>(() => {});
			let done = false;
			const wait = waitForSettledWithTimeout(
				[neverResolves],
				PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS,
			).then(() => {
				done = true;
			});

			await vi.advanceTimersByTimeAsync(PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS - 1);
			expect(done).toBe(false);

			await vi.advanceTimersByTimeAsync(1);
			await wait;
			expect(done).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});

function createEventContext(options?: {
	route?: () => Promise<void>;
	pages?: Page[];
}) {
	const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
	const context = {
		on: (event: string, listener: (...args: unknown[]) => void) => {
			const existing = listeners.get(event) ?? [];
			existing.push(listener);
			listeners.set(event, existing);
		},
		off: (event: string, listener: (...args: unknown[]) => void) => {
			const existing = listeners.get(event);
			if (!existing) {
				return;
			}
			listeners.set(
				event,
				existing.filter((entry) => entry !== listener),
			);
		},
		route: options?.route ?? vi.fn(async () => {}),
		unroute: vi.fn(async () => {}),
		pages: () => options?.pages ?? [],
	} as unknown as BrowserContext;

	return {
		context,
		emit: (event: string, ...args: unknown[]) => {
			for (const listener of listeners.get(event) ?? []) {
				listener(...args);
			}
		},
	};
}

function createEventPage(initialUrl = "about:blank") {
	const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
	const mainFrame = {
		url: () => initialUrl,
	} as unknown as Frame & { page: () => Page };
	const page = {
		on: (event: string, listener: (...args: unknown[]) => void) => {
			const existing = listeners.get(event) ?? [];
			existing.push(listener);
			listeners.set(event, existing);
		},
		off: (event: string, listener: (...args: unknown[]) => void) => {
			const existing = listeners.get(event);
			if (!existing) {
				return;
			}
			listeners.set(
				event,
				existing.filter((entry) => entry !== listener),
			);
		},
		url: () => initialUrl,
		isClosed: () => false,
		mainFrame: () => mainFrame,
	} as unknown as Page;
	mainFrame.page = () => page;

	return {
		page,
		emit: (event: string, ...args: unknown[]) => {
			for (const listener of listeners.get(event) ?? []) {
				listener(...args);
			}
		},
	};
}

function createConsoleMessage(page: Page, text: string): ConsoleMessage {
	return {
		type: () => "error",
		text: () => text,
		page: () => page,
		location: () => ({
			url: "https://example.com/app.js",
			lineNumber: 9,
			columnNumber: 0,
		}),
	} as unknown as ConsoleMessage;
}

function createWebError(page: Page, error: Error): WebError {
	return {
		page: () => page,
		error: () => error,
	} as unknown as WebError;
}

function createMockPageTracker(): BrowserPageTracker {
	return {
		registerContext: vi.fn(() => "ctx-0"),
		registerPage: vi.fn(),
		unregisterPage: vi.fn(),
		pageIdFor: vi.fn(() => "page-0"),
		startDocumentNavigation: vi.fn(),
		getNetworkParent: vi.fn(() => ({
			spanId: "root",
			routeAssociation: "root" as const,
		})),
		recordConsoleMessage: vi.fn(),
		recordPageError: vi.fn(),
		handleFrameNavigated: vi.fn(),
	} as unknown as BrowserPageTracker;
}

function createDeferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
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

function createRequest(
	url: string,
	headers: Record<string, string> = {},
	options: {
		method?: string;
		resourceType?: string;
		isNavigationRequest?: boolean;
		page?: Page;
		allHeaders?: () => Promise<Record<string, string>>;
		timing?: {
			startTime: number;
			responseStart: number;
			responseEnd: number;
		};
	} = {},
): Request {
	const timing = options.timing ?? {
		startTime: new Date("2025-11-06T10:00:00.000Z").getTime(),
		responseStart: 10,
		responseEnd: 20,
	};
	return {
		url: () => url,
		method: () => options.method ?? "GET",
		headers: () => headers,
		allHeaders: options.allHeaders ?? (async () => headers),
		resourceType: () => options.resourceType ?? "other",
		isNavigationRequest: () => options.isNavigationRequest === true,
		frame: () => {
			if (!options.page) {
				throw new Error("No frame");
			}
			return options.page.mainFrame();
		},
		timing: () => ({
			startTime: timing.startTime,
			domainLookupStart: -1,
			domainLookupEnd: -1,
			connectStart: -1,
			connectEnd: -1,
			secureConnectionStart: -1,
			requestStart: 0,
			responseStart: timing.responseStart,
			responseEnd: timing.responseEnd,
		}),
	} as unknown as Request;
}

function createRoute(): Route & {
	fallbackOptions?: { headers?: Record<string, string> };
} {
	const route = {
		fallbackOptions: undefined as
			| { headers?: Record<string, string> }
			| undefined,
		fallback: async (options?: { headers?: Record<string, string> }) => {
			route.fallbackOptions = options;
		},
	};

	return route as unknown as Route & {
		fallbackOptions?: { headers?: Record<string, string> };
	};
}

function createResponse(
	status: number,
	headers: Record<string, string> | Error,
	request?: Request,
	options?: {
		allHeaders?: () => Promise<Record<string, string>>;
	},
): Response {
	return {
		status: () => status,
		request: () => request,
		headers: () => {
			if (headers instanceof Error) {
				throw headers;
			}
			return headers;
		},
		allHeaders:
			options?.allHeaders ??
			(async () => {
				if (headers instanceof Error) {
					throw headers;
				}
				return headers;
			}),
	} as Response;
}
