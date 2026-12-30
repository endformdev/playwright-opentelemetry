import type { SpanAttributeValue } from "./otel";

/**
 * Node `globalThis.fetch` calls made during a test, its fixtures, or its hooks.
 * The fixture records each call (with its `traceparent` span ID, optional
 * `withSpan` parent span ID, response metadata, and user call-site location)
 * and hands them to the reporter so it can attach `playwright.test.phase` and
 * parent each span under its enclosing Playwright step.
 */
export const TEST_FETCHES_ATTACHMENT_NAME =
	"playwright-opentelemetry-test-fetches";
export const ABANDONED_TEST_FETCH_MESSAGE =
	"Fetch still pending when test ended";

export interface TestFetchLocation {
	file: string;
	line: number;
	column: number;
}

export interface CapturedTestFetch {
	/** 16-char hex span ID (also sent in `traceparent` when propagating). */
	spanId: string;
	/**
	 * Explicit parent span ID when called inside `withSpan(...)` for the active
	 * trace. Omitted otherwise so the reporter parents the span under its
	 * enclosing Playwright step or the root test span.
	 */
	parentSpanId?: string;
	/** Upper case HTTP method. */
	method: string;
	/** Full URL passed to `fetch()`. */
	url: string;
	/** ISO timestamp when `fetch()` started. */
	startTime: string;
	/** ISO timestamp when `fetch()` settled (or when the test ended if abandoned). */
	endTime?: string;
	statusCode?: number;
	/** Only {@link RECORDED_TEST_FETCH_RESPONSE_HEADERS}, keyed in lower case. */
	responseHeaders?: Record<string, string>;
	/** Error name when `fetch()` rejected. */
	errorType?: string;
	/** Error message when `fetch()` rejected or was still pending when the test ended. */
	errorMessage?: string;
	/** True when `fetch()` had not settled by the time test capture ended. */
	abandoned?: boolean;
	/**
	 * User call site where `fetch()` was called, with `file` relative to
	 * Playwright's `rootDir` using forward slashes.
	 */
	location?: TestFetchLocation;
}

export interface TestFetchesHandoff {
	fetches: CapturedTestFetch[];
}

export const RECORDED_TEST_FETCH_RESPONSE_HEADERS = [
	"content-type",
	"cache-control",
] as const;

export function parseTestFetchesHandoff(body: string): CapturedTestFetch[] {
	const parsed = JSON.parse(body) as Partial<TestFetchesHandoff> | null;
	if (!Array.isArray(parsed?.fetches)) {
		throw new Error("expected {fetches: [...]}");
	}
	return parsed.fetches.filter(isCapturedTestFetch);
}

function isCapturedTestFetch(value: unknown): value is CapturedTestFetch {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const entry = value as Record<string, unknown>;
	if (
		typeof entry.spanId !== "string" ||
		typeof entry.method !== "string" ||
		typeof entry.url !== "string" ||
		typeof entry.startTime !== "string" ||
		Number.isNaN(new Date(entry.startTime).getTime())
	) {
		return false;
	}
	if (
		entry.endTime !== undefined &&
		(typeof entry.endTime !== "string" ||
			Number.isNaN(new Date(entry.endTime).getTime()))
	) {
		return false;
	}
	if (entry.abandoned !== undefined && typeof entry.abandoned !== "boolean") {
		return false;
	}
	if (entry.location !== undefined && !isTestFetchLocation(entry.location)) {
		return false;
	}
	return true;
}

function isTestFetchLocation(value: unknown): value is TestFetchLocation {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const loc = value as Record<string, unknown>;
	return (
		typeof loc.file === "string" &&
		typeof loc.line === "number" &&
		typeof loc.column === "number"
	);
}

/** HTTP client span attributes for a Node `globalThis.fetch` call. */
export function testFetchHttpAttributes({
	method,
	url,
	statusCode,
	responseHeaders,
	errorType,
}: {
	method: string;
	url: string;
	statusCode?: number;
	responseHeaders?: Record<string, string>;
	errorType?: string;
}): Record<string, SpanAttributeValue> {
	const attributes: Record<string, SpanAttributeValue> = {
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
	} else if (errorType !== undefined) {
		attributes["error.type"] = errorType;
	}

	const contentType = responseHeaders?.["content-type"];
	const cacheControl = responseHeaders?.["cache-control"];
	if (contentType) {
		attributes["http.response.header.content-type"] = [contentType];
	}
	if (cacheControl) {
		attributes["http.response.header.cache-control"] = [cacheControl];
	}

	return attributes;
}

function serverPort(url: URL): number {
	if (url.port) {
		return Number.parseInt(url.port, 10);
	}
	return url.protocol === "https:" ? 443 : 80;
}
