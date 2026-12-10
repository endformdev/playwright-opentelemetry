import { generateSpanId, traceparentHeader } from "../shared/otel";
import {
	finishOpenCustomSpans,
	registerPlaywrightOtelRuntime,
} from "./custom-spans";
import type { FixtureSpan, TestTraceContext } from "./trace-context";
import { getWorkerTraceState } from "./worker-trace-state";

const SPAN_KIND_CLIENT = 3;
const SPAN_STATUS_CODE_UNSET = 0;
const SPAN_STATUS_CODE_ERROR = 2;

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

export function runWithTestFetchCapture<T>(
	traceContext: TestTraceContext,
	callback: () => Promise<T>,
	options: { propagateTraceHeaders?: boolean } = {},
): Promise<T> {
	registerPlaywrightOtelRuntime();
	ensureFetchPatched();
	const state = getWorkerTraceState();
	const previous = {
		activeTraceContext: state.activeTraceContext,
		propagateTraceHeaders: state.propagateTraceHeaders,
	};
	state.activeTraceContext = traceContext;
	state.propagateTraceHeaders = options.propagateTraceHeaders === true;
	return (async () => {
		try {
			return await callback();
		} finally {
			finishOpenCustomSpans(traceContext);
			state.activeTraceContext = previous.activeTraceContext;
			state.propagateTraceHeaders = previous.propagateTraceHeaders;
		}
	})();
}

export function resetTestFetchCaptureForTest(): void {
	const state = getWorkerTraceState();
	if (
		state.patchedFetch &&
		globalThis.fetch === state.patchedFetch &&
		state.originalFetch
	) {
		globalThis.fetch = state.originalFetch;
	}
	state.originalFetch = undefined;
	state.patchedFetch = undefined;
	state.activeTraceContext = undefined;
	state.propagateTraceHeaders = false;
}

function ensureFetchPatched(): void {
	const state = getWorkerTraceState();
	if (state.patchedFetch && globalThis.fetch === state.patchedFetch) {
		return;
	}

	state.originalFetch = globalThis.fetch.bind(globalThis) as typeof fetch;
	state.patchedFetch = patchedFetch;
	globalThis.fetch = patchedFetch;
}

const patchedFetch: typeof fetch = async (input, init) => {
	const state = getWorkerTraceState();
	const traceContext = state.activeTraceContext;
	const scope = state.scopeStorage.getStore();
	if (!traceContext || scope?.captureFetch === false) {
		return state.originalFetch
			? state.originalFetch(input, init)
			: globalThis.fetch(input, init);
	}

	if (!state.originalFetch) {
		return globalThis.fetch(input, init);
	}

	// The span's ID goes out with the request, so the spans of the service
	// that answers become its children.
	const spanId = generateSpanId();
	const parentSpanId =
		scope?.traceId === traceContext.traceId && scope.parentSpanId
			? scope.parentSpanId
			: traceContext.rootSpanId;
	const sentInit = state.propagateTraceHeaders
		? withTraceparent(
				input,
				init,
				traceparentHeader(traceContext.traceId, spanId),
			)
		: init;

	const startTime = new Date();
	try {
		const response = await state.originalFetch(input, sentInit);
		traceContext.addSpan(
			createFetchSpan({
				spanId,
				parentSpanId,
				input,
				init,
				traceContext,
				startTime,
				endTime: new Date(),
				statusCode: response.status,
				contentType: response.headers.get("content-type"),
				cacheControl: response.headers.get("cache-control"),
			}),
		);
		return response;
	} catch (error) {
		traceContext.addSpan(
			createFetchSpan({
				spanId,
				parentSpanId,
				input,
				init,
				traceContext,
				startTime,
				endTime: new Date(),
				error,
			}),
		);
		throw error;
	}
};

/**
 * Keeps the kind of headers the test passed. Leaves a `traceparent` the test
 * set itself alone.
 */
function withTraceparent(
	input: FetchInput,
	init: FetchInit,
	traceparent: string,
): FetchInit {
	// Without headers of its own, fetch() sends those of its Request.
	const existing =
		init?.headers ?? (input instanceof Request ? input.headers : undefined);
	if (new Headers(existing).has("traceparent")) {
		return init;
	}

	let headers: NonNullable<NonNullable<FetchInit>["headers"]>;
	if (existing instanceof Headers) {
		headers = new Headers(existing);
		headers.set("traceparent", traceparent);
	} else if (Array.isArray(existing)) {
		headers = [...existing, ["traceparent", traceparent]];
	} else {
		headers = { ...existing, traceparent };
	}
	return { ...init, headers };
}

function createFetchSpan({
	spanId,
	parentSpanId,
	input,
	init,
	traceContext,
	startTime,
	endTime,
	statusCode,
	contentType,
	cacheControl,
	error,
}: {
	spanId: string;
	parentSpanId: string;
	input: FetchInput;
	init: FetchInit;
	traceContext: TestTraceContext;
	startTime: Date;
	endTime: Date;
	statusCode?: number;
	contentType?: string | null;
	cacheControl?: string | null;
	error?: unknown;
}): FixtureSpan {
	const method = getFetchMethod(input, init);
	const url = getFetchUrl(input);
	const attributes = createHttpAttributes({
		method,
		url,
		statusCode,
		contentType,
		cacheControl,
		error,
	});
	const failed =
		error !== undefined || (statusCode !== undefined && statusCode >= 400);

	return {
		traceId: traceContext.traceId,
		spanId,
		parentSpanId,
		name: `HTTP ${method}`,
		kind: SPAN_KIND_CLIENT,
		startTime,
		endTime,
		status: failed
			? { code: SPAN_STATUS_CODE_ERROR, message: errorMessage(error) }
			: { code: SPAN_STATUS_CODE_UNSET },
		attributes,
		events: [],
	};
}

function createHttpAttributes({
	method,
	url,
	statusCode,
	contentType,
	cacheControl,
	error,
}: {
	method: string;
	url: string;
	statusCode?: number;
	contentType?: string | null;
	cacheControl?: string | null;
	error?: unknown;
}): FixtureSpan["attributes"] {
	const attributes: FixtureSpan["attributes"] = {
		"http.request.method": method,
		"http.resource.type": "fetch",
		"url.full": url,
	};

	try {
		const parsedUrl = new URL(url);
		attributes["url.path"] = parsedUrl.pathname;
		attributes["server.address"] = parsedUrl.hostname;
		attributes["server.port"] = serverPort(parsedUrl);
		if (parsedUrl.search) {
			attributes["url.query"] = parsedUrl.search.slice(1);
		}
	} catch {
		// Relative or non-standard fetch URLs still keep url.full.
	}

	if (statusCode !== undefined) {
		attributes["http.response.status_code"] = statusCode;
		if (statusCode >= 400) {
			attributes["error.type"] = statusCode.toString();
		}
	} else if (error !== undefined) {
		attributes["error.type"] = errorType(error);
	}

	if (contentType) {
		attributes["http.response.header.content-type"] = [contentType];
	}
	if (cacheControl) {
		attributes["http.response.header.cache-control"] = [cacheControl];
	}

	return attributes;
}

function getFetchMethod(input: FetchInput, init?: FetchInit): string {
	const method =
		init?.method ?? (input instanceof Request ? input.method : "GET");
	return method.toUpperCase();
}

function getFetchUrl(input: FetchInput): string {
	if (input instanceof Request) {
		return input.url;
	}
	return input.toString();
}

function serverPort(url: URL): number {
	if (url.port) {
		return Number.parseInt(url.port, 10);
	}
	return url.protocol === "https:" ? 443 : 80;
}

function errorType(error: unknown): string {
	if (error instanceof Error && error.name) {
		return error.name;
	}
	return "Error";
}

function errorMessage(error: unknown): string | undefined {
	return error instanceof Error && error.message ? error.message : undefined;
}
