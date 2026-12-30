import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import type { Browser, TestInfo } from "@playwright/test";
import type { ResolvedPlaywrightOpentelemetryConfig } from "../shared/config";
import { filterRetainedDestinations } from "../shared/destinations";
import {
	type FixtureHandoffTestInfo,
	STORAGE_STATE_HANDOFF_FILE,
	writeFixtureHandoffFile,
} from "../shared/fixture-handoff";
import {
	type PlaywrightTraceOption,
	shouldRetainPlaywrightTrace,
} from "../shared/playwright-trace";
import {
	BROWSER_CONTEXT_WRAPPER_FILE,
	type BrowserContextLocation,
	type CapturedBrowserContextStorageState,
	type SanitizedStorageState,
	sanitizeStorageState,
	STORAGE_STATE_ATTACHMENT_NAME,
	type StorageStateHandoff,
} from "../shared/storage-state";

type RecordingOptions = {
	/** Playwright's `rootDir`; recorded locations and paths are relative to it. */
	rootDir: string;
	/**
	 * Resolved sanitized `storageState` for the current test, inherited by
	 * `browser.newContext()` calls that do not specify `storageState`.
	 */
	defaultStorageState?: SanitizedStorageState;
};

type Recording = RecordingOptions & {
	contexts: CapturedBrowserContextStorageState[];
};

type CaptureState = {
	/** The test whose `browser.newContext()` calls are being recorded. */
	recording?: Recording;
	/** Prevents re-entrant recording if an implementation calls `newContext` recursively. */
	depth: number;
};

// On globalThis so the ESM and CommonJS builds of this module share one
// state: the wrapper is installed once per process, whichever build did it.
const STATE_KEY = Symbol.for("playwright-opentelemetry.storage-state-capture");
const WRAPPED = Symbol.for("playwright-opentelemetry.browser-context-wrapper");
const state = ((globalThis as { [STATE_KEY]?: CaptureState })[STATE_KEY] ??= {
	depth: 0,
});

type AnyFunction = Function;

/**
 * Wraps `Browser.newContext` without changing where Playwright says the
 * `Create context` step came from. Playwright skips frames of Node's own
 * modules when locating a step, and this wrapper is compiled with such a file
 * name. `begin` and `end` are not on the stack while `original` runs.
 */
const createWrapper = vm.compileFunction(
	`return function (...args) {
	const call = begin(args);
	let result;
	try {
		result = Reflect.apply(original, this, args);
	} catch (error) {
		end(call, undefined);
		throw error;
	}
	return end(call, result);
};`,
	["original", "begin", "end"],
	{ filename: BROWSER_CONTEXT_WRAPPER_FILE },
) as <Call>(
	original: AnyFunction,
	begin: (args: unknown[]) => Call,
	end: (call: Call, result: unknown) => unknown,
) => AnyFunction;

/**
 * Records sanitized `storageState` metadata for `browser.newContext()` calls
 * (including `browser.newPage()`, which delegates to `browser.newContext()`).
 * Does nothing while no recording is active.
 */
export function captureBrowserContextStorageState(browser: Browser): void {
	try {
		const prototype = Object.getPrototypeOf(browser) as Record<
			string,
			unknown
		> | null;
		const target =
			prototype &&
			prototype !== Object.prototype &&
			typeof prototype.newContext === "function"
				? prototype
				: (browser as unknown as Record<string, unknown>);
		const original = target.newContext;
		if (typeof original !== "function" || isWrapped(original)) {
			return;
		}
		target.newContext = markWrapped(
			createWrapper(original, beginNewContext, endNewContext),
		);
	} catch {
		// Context creation stays unrecorded; the test must not notice.
	}
}

export type StorageStateRecording = {
	/** Stops recording and returns the captured `browser.newContext()` calls in order. */
	stop(): CapturedBrowserContextStorageState[];
};

export function startStorageStateRecording(
	options: RecordingOptions,
): StorageStateRecording {
	const recording: Recording = { ...options, contexts: [] };
	const previous = state.recording;
	state.recording = recording;
	return {
		stop() {
			if (state.recording === recording) {
				state.recording = previous;
			}
			return recording.contexts;
		},
	};
}

export function resetStorageStateCaptureForTest(): void {
	state.recording = undefined;
	state.depth = 0;
}

function beginNewContext(args: unknown[]): undefined {
	state.depth++;
	const recording = state.recording;
	if (state.depth > 1 || !recording) {
		return undefined;
	}

	try {
		const location = callSite(recording.rootDir);
		// Skip internal Playwright calls (such as `_contextFactory` creating
		// the built-in `context` fixture); those are attributed from the test's
		// resolved default `storageState`.
		if (!location) {
			return undefined;
		}

		const options = args[0];
		const hasExplicitStorageState =
			typeof options === "object" &&
			options !== null &&
			"storageState" in options;
		const storageState = hasExplicitStorageState
			? sanitizeStorageState(
					(options as { storageState?: unknown }).storageState,
					recording.rootDir,
				)
			: recording.defaultStorageState;

		recording.contexts.push({
			...(storageState !== undefined && { storageState }),
			location,
		});
	} catch {
		// Never interfere with context creation.
	}
	return undefined;
}

function endNewContext(_call: undefined, result: unknown): unknown {
	state.depth--;
	return result;
}

const STACK_FRAME_LOCATION = /^\s*at (?:.*? \()?(.+?):(\d+):(\d+)\)?$/;
const PLAYWRIGHT_PACKAGE_FILE =
	/[/\\]node_modules[/\\](?:playwright|playwright-core|@playwright[/\\]test)[/\\]/;

/**
 * Where `browser.newContext()` was called from: the first frame below the
 * wrapper that Playwright would also take as the `Create context` step's
 * location.
 */
function callSite(rootDir: string): BrowserContextLocation | undefined {
	const stackTraceLimit = Error.stackTraceLimit;
	Error.stackTraceLimit = Math.max(stackTraceLimit, 20);
	const stack = new Error().stack?.split("\n") ?? [];
	Error.stackTraceLimit = stackTraceLimit;

	const wrapperIndex = stack.findIndex((line) =>
		line.includes(BROWSER_CONTEXT_WRAPPER_FILE),
	);
	if (wrapperIndex === -1) {
		return undefined;
	}

	for (const line of stack.slice(wrapperIndex + 1)) {
		const match = STACK_FRAME_LOCATION.exec(line);
		if (!match) {
			continue;
		}
		const file = match[1].startsWith("file://")
			? fileURLToPath(match[1])
			: match[1];
		if (!path.isAbsolute(file) || PLAYWRIGHT_PACKAGE_FILE.test(file)) {
			continue;
		}
		return {
			file: path.relative(rootDir, file).replace(/\\/g, "/"),
			line: Number(match[2]),
			column: Number(match[3]),
		};
	}
	return undefined;
}

type HandOffStorageStateOptions = {
	trace: PlaywrightTraceOption | undefined;
	testInfo: FixtureHandoffTestInfo &
		Pick<TestInfo, "attach" | "expectedStatus" | "status">;
};

/**
 * Hands sanitized storageState signals to the reporter, if anything keeps this
 * test and any storageState signal was present. Never rejects.
 */
export async function handOffStorageState(
	handoff: StorageStateHandoff,
	config: ResolvedPlaywrightOpentelemetryConfig,
	options: HandOffStorageStateOptions,
): Promise<void> {
	try {
		const hasSignal =
			handoff.defaultStorageState !== undefined ||
			handoff.hasDefaultStorageState === true ||
			handoff.contexts.some((entry) => entry.storageState !== undefined);
		if (!hasSignal) {
			return;
		}

		const retainsTrace = (trace: PlaywrightTraceOption | null) =>
			shouldRetainPlaywrightTrace(trace ?? options.trace, options.testInfo);
		const retained =
			(config.storeTraceZip && retainsTrace(config.trace)) ||
			[config.otlpDestinations, config.playwrightTraceApiDestinations].some(
				(destinations) =>
					filterRetainedDestinations(destinations, config.trace, retainsTrace)
						.length > 0,
			);
		if (!retained) {
			return;
		}

		const body = JSON.stringify(handoff);
		if (config.attachFixtureData) {
			await options.testInfo.attach(STORAGE_STATE_ATTACHMENT_NAME, {
				body,
				contentType: "application/json",
			});
			return;
		}
		await writeFixtureHandoffFile(
			options.testInfo,
			STORAGE_STATE_HANDOFF_FILE,
			body,
		);
	} catch (error) {
		console.warn(
			`Failed to store storageState metadata: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function isWrapped(method: AnyFunction): boolean {
	return (method as { [WRAPPED]?: boolean })[WRAPPED] === true;
}

function markWrapped(wrapper: AnyFunction): AnyFunction {
	(wrapper as { [WRAPPED]?: boolean })[WRAPPED] = true;
	return wrapper;
}
