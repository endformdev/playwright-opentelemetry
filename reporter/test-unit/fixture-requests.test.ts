import type { Request, Response, Route } from "@playwright/test";
import { describe, expect, it } from "vitest";
import {
	propagateRouteTraceHeaders,
	storeRequestTraceContext,
} from "../src/fixture/network-propagator";
import {
	detectResourceType,
	fixtureCaptureRequestResponse,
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
): Request {
	return {
		url: () => url,
		method: () => "GET",
		headers: () => headers,
		allHeaders: async () => headers,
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
): Response {
	return {
		status: () => status,
		allHeaders: async () => {
			if (headers instanceof Error) {
				throw headers;
			}
			return headers;
		},
	} as Response;
}
