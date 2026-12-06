import {
	test as base,
	type Page,
	type Request,
	type Response,
	type Route,
} from "@playwright/test";
import { describe, expect, it, vi } from "vitest";
import type { BrowserPageTracker } from "../src/fixture/browser-page-tracker";
import {
	propagateRouteTraceHeaders,
	storeRequestTraceContext,
} from "../src/fixture/network-propagator";
import { createPlaywrightOtelTest } from "../src/fixture/playwright-opentelemetry-fixture";
import {
	detectResourceType,
	fixtureCaptureRequestResponse,
} from "../src/fixture/request-response-capture";
import type { TestTraceContext } from "../src/fixture/trace-context";
import { generateSpanId, generateTraceId } from "../src/shared/otel";

type PageFixture = (
	options: {
		page: Page;
		testTraceContext: TestTraceContext;
		browserPageTracker: BrowserPageTracker;
	},
	use: (page: Page) => Promise<void>,
) => Promise<void>;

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
});

describe("page fixture request capture teardown", () => {
	it("flushes pending responses and awaits in-flight captures on teardown", async () => {
		const pageFixture = getPageFixture();
		const traceContext = createTraceContext();
		const page = createEventPage();
		const browserPageTracker = createMockPageTracker();

		const deferredHeaders = createDeferred<Record<string, string>>();
		const request = createRequest(
			"https://example.com/api/no-store",
			{},
			{
				method: "POST",
				resourceType: "fetch",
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
			() => deferredHeaders.promise,
			request,
		);

		let fixtureFinished = false;
		const fixtureRun = pageFixture(
			{
				page: page.page,
				testTraceContext: traceContext,
				browserPageTracker,
			},
			async () => {
				page.emit("response", response);
				// requestfinished never fires (unconsumed no-store body on final page)
			},
		).then(() => {
			fixtureFinished = true;
		});

		await Promise.resolve();
		await Promise.resolve();
		expect(fixtureFinished).toBe(false);

		deferredHeaders.resolve({
			"content-type": "application/json",
			"cache-control": "no-store",
		});
		await fixtureRun;

		expect(fixtureFinished).toBe(true);
		expect(traceContext.spans).toHaveLength(1);
		expect(traceContext.spans[0]).toEqual(
			expect.objectContaining({
				name: "HTTP POST",
				attributes: expect.objectContaining({
					"url.path": "/api/no-store",
					"http.response.status_code": 200,
					"http.resource.type": "fetch",
					"http.response.header.cache-control": ["no-store"],
				}),
			}),
		);
	});
});

function getPageFixture(): PageFixture {
	const extend = vi.spyOn(base, "extend").mockReturnValue(base);
	try {
		createPlaywrightOtelTest(base);
		return extend.mock.calls[0][0].page as unknown as PageFixture;
	} finally {
		extend.mockRestore();
	}
}

function createEventPage() {
	const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
	const page = {
		on: (event: string, listener: (...args: unknown[]) => void) => {
			const existing = listeners.get(event) ?? [];
			existing.push(listener);
			listeners.set(event, existing);
		},
		mainFrame: () => ({}),
	} as unknown as Page;

	return {
		page,
		emit: (event: string, ...args: unknown[]) => {
			for (const listener of listeners.get(event) ?? []) {
				listener(...args);
			}
		},
	};
}

function createMockPageTracker(): BrowserPageTracker {
	return {
		registerPage: vi.fn(),
		unregisterPage: vi.fn(),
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
		allHeaders: async () => headers,
		resourceType: () => options.resourceType ?? "other",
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
	headers:
		| Record<string, string>
		| Error
		| (() => Promise<Record<string, string>>),
	request?: Request,
): Response {
	return {
		status: () => status,
		request: () => request,
		allHeaders: async () => {
			if (headers instanceof Error) {
				throw headers;
			}
			if (typeof headers === "function") {
				return headers();
			}
			return headers;
		},
	} as Response;
}
