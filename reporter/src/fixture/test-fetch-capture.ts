import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TestInfo } from "@playwright/test";
import type { ResolvedPlaywrightOpentelemetryConfig } from "../shared/config";
import { filterRetainedDestinations } from "../shared/destinations";
import {
	type FixtureHandoffTestInfo,
	TEST_FETCHES_HANDOFF_FILE,
	writeFixtureHandoffFile,
} from "../shared/fixture-handoff";
import { generateSpanId, traceparentHeader } from "../shared/otel";
import {
	type PlaywrightTraceOption,
	shouldRetainPlaywrightTrace,
} from "../shared/playwright-trace";
import {
	type CapturedTestFetch,
	RECORDED_TEST_FETCH_RESPONSE_HEADERS,
	TEST_FETCHES_ATTACHMENT_NAME,
	type TestFetchesHandoff,
	type TestFetchLocation,
} from "../shared/test-fetches";
import {
	finishOpenCustomSpans,
	registerPlaywrightOtelRuntime,
} from "./custom-spans";
import type { TestTraceContext } from "./trace-context";
import { getWorkerTraceState } from "./worker-trace-state";

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

const STACK_FRAME_LOCATION =
	/^\s*at (?:async )?(?:.*? \()?(.+?):(\d+):(\d+)\)?$/;
const PLAYWRIGHT_PACKAGE_FILE =
	/[/\\]node_modules[/\\](?:playwright|playwright-core|@playwright[/\\]test)[/\\]/;
const PLAYWRIGHT_OTEL_PACKAGE_FILE =
	/[/\\]node_modules[/\\]playwright-opentelemetry[/\\]/;
const INTERNAL_PLAYWRIGHT_OTEL_FILE =
	/(?:^|\/)playwright-opentelemetry\/(?:reporter\/)?(?:dist\/(?:fixture|index|playwright-opentelemetry-fixture-[^/]+)\.(?:mjs|cjs|js)|src\/fixture\/[^/]+\.ts)$/;
const WINDOWS_DRIVE_PATH = /^[a-zA-Z]:[/\\]/;

const CURRENT_MODULE_FILE = resolveCurrentModuleFile();

function resolveCurrentModuleFile(): string | undefined {
	try {
		return fileURLToPath(import.meta.url).replace(/\\/g, "/");
	} catch {
		return undefined;
	}
}

export function runWithTestFetchCapture<T>(
	traceContext: TestTraceContext,
	callback: () => Promise<T>,
	options: { propagateTraceHeaders?: boolean; rootDir?: string } = {},
): Promise<T> {
	registerPlaywrightOtelRuntime();
	ensureFetchPatched();
	const state = getWorkerTraceState();
	const previous = {
		activeTraceContext: state.activeTraceContext,
		propagateTraceHeaders: state.propagateTraceHeaders,
		rootDir: traceContext.rootDir,
	};
	state.activeTraceContext = traceContext;
	state.propagateTraceHeaders = options.propagateTraceHeaders === true;
	if (options.rootDir !== undefined) {
		traceContext.rootDir = options.rootDir;
	}
	return (async () => {
		try {
			return await callback();
		} finally {
			finishOpenCustomSpans(traceContext);
			if (options.rootDir !== undefined) {
				traceContext.rootDir = previous.rootDir;
			}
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

	// Capture the user call site synchronously before the first await.
	const location = captureCallSite(traceContext.rootDir);

	// The span's ID goes out with the request, so the spans of the service
	// that answers become its children.
	const spanId = generateSpanId();
	const explicitParentSpanId =
		scope?.traceId === traceContext.traceId && scope.parentSpanId
			? scope.parentSpanId
			: undefined;
	const sentInit = state.propagateTraceHeaders
		? withTraceparent(
				input,
				init,
				traceparentHeader(traceContext.traceId, spanId),
			)
		: init;

	const captured: CapturedTestFetch = {
		spanId,
		...(explicitParentSpanId !== undefined
			? { parentSpanId: explicitParentSpanId }
			: {}),
		method: getFetchMethod(input, init),
		url: getFetchUrl(input),
		startTime: new Date().toISOString(),
		...(location !== undefined ? { location } : {}),
	};
	(traceContext.testFetches ??= []).push(captured);

	try {
		const response = await state.originalFetch(input, sentInit);
		recordResponse(captured, response);
		return response;
	} catch (error) {
		captured.endTime = new Date().toISOString();
		captured.errorType = errorType(error);
		const message = errorMessage(error);
		if (message !== undefined) {
			captured.errorMessage = message;
		}
		throw error;
	}
};

function recordResponse(captured: CapturedTestFetch, response: Response): void {
	captured.endTime = new Date().toISOString();
	try {
		captured.statusCode = response.status;
		const recorded: Record<string, string> = {};
		for (const name of RECORDED_TEST_FETCH_RESPONSE_HEADERS) {
			const value = response.headers?.get(name);
			if (value) {
				recorded[name] = value;
			}
		}
		if (Object.keys(recorded).length > 0) {
			captured.responseHeaders = recorded;
		}
	} catch {
		// Keep what was read; never fail the user's fetch call.
	}
}

type HandOffTestFetchesOptions = {
	trace: PlaywrightTraceOption | undefined;
	testInfo: FixtureHandoffTestInfo &
		Pick<TestInfo, "attach" | "expectedStatus" | "status">;
};

/**
 * Hands the recorded `globalThis.fetch` calls to the reporter, if anything
 * keeps this test. Never rejects: a test must not fail because its fetch
 * telemetry couldn't be stored.
 */
export async function handOffTestFetches(
	fetches: CapturedTestFetch[],
	config: ResolvedPlaywrightOpentelemetryConfig,
	options: HandOffTestFetchesOptions,
): Promise<void> {
	try {
		const retainsTrace = (trace: PlaywrightTraceOption | null) =>
			shouldRetainPlaywrightTrace(trace ?? options.trace, options.testInfo);
		const retained =
			(config.storeTraceZip && retainsTrace(config.trace)) ||
			[config.otlpDestinations, config.playwrightTraceApiDestinations].some(
				(destinations) =>
					filterRetainedDestinations(destinations, config.trace, retainsTrace)
						.length > 0,
			);
		if (fetches.length === 0 || !retained) {
			return;
		}

		const handoff: TestFetchesHandoff = { fetches };
		const body = JSON.stringify(handoff);
		if (config.attachFixtureData) {
			await options.testInfo.attach(TEST_FETCHES_ATTACHMENT_NAME, {
				body,
				contentType: "application/json",
			});
			return;
		}
		await writeFixtureHandoffFile(
			options.testInfo,
			TEST_FETCHES_HANDOFF_FILE,
			body,
		);
	} catch (error) {
		console.warn(
			`Failed to store test fetch spans: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function captureCallSite(
	rootDir: string | undefined,
): TestFetchLocation | undefined {
	const stackTraceLimit = Error.stackTraceLimit;
	try {
		Error.stackTraceLimit = Math.max(stackTraceLimit, 20);
		const holder: { stack?: string } = {};
		if (typeof Error.captureStackTrace === "function") {
			Error.captureStackTrace(holder, patchedFetch);
		}
		const location = parseCallSiteFromStack(holder.stack, rootDir);
		if (location) {
			return location;
		}
		return parseCallSiteFromStack(new Error().stack, rootDir);
	} catch {
		return undefined;
	} finally {
		Error.stackTraceLimit = stackTraceLimit;
	}
}

/**
 * Extracts the first user call-site frame from a V8 stack trace, skipping
 * Node internals, Playwright packages, and `playwright-opentelemetry` frames.
 * Returns `file` relative to `rootDir` (when provided) with forward slashes.
 */
export function parseCallSiteFromStack(
	stack: string | undefined,
	rootDir: string | undefined,
): TestFetchLocation | undefined {
	if (!stack) {
		return undefined;
	}

	for (const line of stack.split("\n")) {
		const match = STACK_FRAME_LOCATION.exec(line);
		if (!match) {
			continue;
		}
		const rawFile = match[1];
		let file: string;
		if (rawFile.startsWith("file://")) {
			try {
				file = fileURLToPath(rawFile);
			} catch {
				continue;
			}
		} else {
			file = rawFile;
		}

		if (!isAbsolutePath(file) || isSkippedStackFrameFile(file)) {
			continue;
		}

		return {
			file: relativePosixPath(rootDir, file),
			line: Number(match[2]),
			column: Number(match[3]),
		};
	}

	return undefined;
}

function isAbsolutePath(file: string): boolean {
	return path.isAbsolute(file) || WINDOWS_DRIVE_PATH.test(file);
}

function isSkippedStackFrameFile(file: string): boolean {
	if (
		PLAYWRIGHT_PACKAGE_FILE.test(file) ||
		PLAYWRIGHT_OTEL_PACKAGE_FILE.test(file)
	) {
		return true;
	}
	const normalized = file.replace(/\\/g, "/");
	if (CURRENT_MODULE_FILE && normalized === CURRENT_MODULE_FILE) {
		return true;
	}
	return INTERNAL_PLAYWRIGHT_OTEL_FILE.test(normalized);
}

function relativePosixPath(rootDir: string | undefined, file: string): string {
	if (rootDir === undefined) {
		return file.replace(/\\/g, "/");
	}
	if (WINDOWS_DRIVE_PATH.test(file) && WINDOWS_DRIVE_PATH.test(rootDir)) {
		return path.win32.relative(rootDir, file).replace(/\\/g, "/");
	}
	return path.relative(rootDir, file).replace(/\\/g, "/");
}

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

function errorType(error: unknown): string {
	if (error instanceof Error && error.name) {
		return error.name;
	}
	return "Error";
}

function errorMessage(error: unknown): string | undefined {
	return error instanceof Error && error.message ? error.message : undefined;
}
