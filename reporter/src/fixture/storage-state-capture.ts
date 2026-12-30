import type { Browser } from "@playwright/test";
import type { ResolvedPlaywrightOpentelemetryConfig } from "../shared/config";
import {
	STORAGE_STATE_HANDOFF_FILE,
	writeFixtureHandoffFile,
} from "../shared/fixture-handoff";
import {
	BROWSER_CONTEXT_WRAPPER_FILE,
	type BrowserContextCallKind,
	type CapturedBrowserContextStorageState,
	type SanitizedStorageState,
	sanitizeStorageState,
	STORAGE_STATE_ATTACHMENT_NAME,
	type StorageStateHandoff,
} from "../shared/storage-state";
import {
	type AnyFunction,
	captureCallFrames,
	createAsyncInvisibleWrapperFactory,
	type FixtureHandoffRetentionOptions,
	shouldRetainFixtureHandoff,
} from "./capture-utils";

type RecordingOptions = {
	/** Playwright's `rootDir`; recorded locations and paths are relative to it. */
	rootDir: string;
	/**
	 * Resolved sanitized `storageState` for the current test, inherited by
	 * `browser.newContext()` / `browser.newPage()` calls that omit `storageState`.
	 */
	defaultStorageState?: SanitizedStorageState;
};

type Recording = RecordingOptions & {
	contexts: CapturedBrowserContextStorageState[];
};

type PendingBeforeTestContext = {
	entry: CapturedBrowserContextStorageState;
	inheritDefault: boolean;
};

type CaptureState = {
	/** The test whose `browser.newContext()` / `browser.newPage()` calls are being recorded. */
	recording?: Recording;
	/** Worker-level `rootDir`, used for `beforeAll` calls before `testTraceContext` starts. */
	workerRootDir?: string;
	/** Contexts opened before a test recording starts (e.g. `beforeAll`), drained by the next test. */
	pendingBeforeTest: PendingBeforeTestContext[];
	/** Prevents double-recording when `browser.newPage()` delegates to `browser.newContext()`. */
	depth: number;
};

const MAX_PENDING_BEFORE_TEST = 64;
const MAX_CAPTURED_FRAMES = 10;

// On globalThis so the ESM and CommonJS builds of this module share one
// state: the wrappers are installed once per process, whichever build did it.
const STATE_KEY = Symbol.for("playwright-opentelemetry.storage-state-capture");
const WRAPPED = Symbol.for("playwright-opentelemetry.browser-context-wrapper");
const state = ((globalThis as { [STATE_KEY]?: CaptureState })[STATE_KEY] ??= {
	pendingBeforeTest: [],
	depth: 0,
});

const createWrapper = createAsyncInvisibleWrapperFactory(
	BROWSER_CONTEXT_WRAPPER_FILE,
);

/**
 * Records sanitized `storageState` metadata for `browser.newContext()` and
 * `browser.newPage()` calls.
 */
export function captureBrowserContextStorageState(
	browser: Browser,
	rootDir?: string,
): void {
	if (rootDir) {
		state.workerRootDir = rootDir;
	}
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
		wrapMethod(target, "newContext", "context");
		wrapMethod(target, "newPage", "page");
	} catch {
		// Context creation stays unrecorded; the test must not notice.
	}
}

function wrapMethod(
	target: Record<string, unknown>,
	methodName: "newContext" | "newPage",
	kind: BrowserContextCallKind,
): void {
	const original = target[methodName];
	if (typeof original !== "function" || isWrapped(original)) {
		return;
	}
	target[methodName] = markWrapped(
		createWrapper(
			original,
			(args) => beginContextCall(kind, args),
			leaveContextCallSync,
			endContextCall,
		),
	);
}

export type StorageStateRecording = {
	/** Stops recording and returns the captured calls in start order. */
	stop(): CapturedBrowserContextStorageState[];
};

export function startStorageStateRecording(
	options: RecordingOptions,
): StorageStateRecording {
	const drained: CapturedBrowserContextStorageState[] = [];
	for (const pending of state.pendingBeforeTest) {
		if (pending.inheritDefault && options.defaultStorageState !== undefined) {
			pending.entry.storageState = options.defaultStorageState;
		}
		drained.push(pending.entry);
	}
	state.pendingBeforeTest.length = 0;

	const recording: Recording = { ...options, contexts: drained };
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

export function clearPendingBeforeTestContexts(): void {
	state.pendingBeforeTest.length = 0;
}

export function resetStorageStateCaptureForTest(): void {
	state.recording = undefined;
	state.workerRootDir = undefined;
	state.pendingBeforeTest.length = 0;
	state.depth = 0;
}

function beginContextCall(
	kind: BrowserContextCallKind,
	args: unknown[],
): CapturedBrowserContextStorageState | undefined {
	state.depth++;
	const recording = state.recording;
	const rootDir = recording?.rootDir ?? state.workerRootDir;
	if (state.depth > 1 || !rootDir) {
		return undefined;
	}

	try {
		const frames = captureCallFrames(BROWSER_CONTEXT_WRAPPER_FILE, rootDir, {
			maxFrames: MAX_CAPTURED_FRAMES,
			forwardSlashes: true,
		});
		// Skip internal Playwright calls (such as `_contextFactory` creating
		// the built-in `context` fixture); those are attributed from the test's
		// resolved default `storageState`.
		if (frames.length === 0) {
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
					rootDir,
				)
			: recording?.defaultStorageState;

		const entry: CapturedBrowserContextStorageState = {
			kind,
			...(storageState !== undefined && { storageState }),
			frames,
			startTimeMs: Date.now(),
		};

		if (recording) {
			recording.contexts.push(entry);
		} else {
			if (state.pendingBeforeTest.length >= MAX_PENDING_BEFORE_TEST) {
				state.pendingBeforeTest.shift();
			}
			state.pendingBeforeTest.push({
				entry,
				inheritDefault: !hasExplicitStorageState,
			});
		}
		return entry;
	} catch {
		// Never interfere with context or page creation.
		return undefined;
	}
}

function leaveContextCallSync(): void {
	state.depth--;
}

function endContextCall(
	entry: CapturedBrowserContextStorageState | undefined,
	error: unknown,
): void {
	if (!entry) {
		return;
	}
	entry.endTimeMs = Date.now();
	if (error === undefined) {
		entry.failed = false;
		return;
	}
	entry.failed = true;
	if (isPreRpcStorageStateError(error)) {
		entry.failedBeforeRpc = true;
	}
}

/**
 * Playwright's `prepareStorageState` reads `storageState` files before sending
 * the `newContext` RPC, so read errors throw without creating a Playwright step.
 */
function isPreRpcStorageStateError(error: unknown): boolean {
	return (
		error instanceof Error &&
		error.message.startsWith("Error reading storage state from ")
	);
}

/**
 * Hands sanitized storageState signals to the reporter, if anything keeps this
 * test and any storageState signal was present. Never rejects.
 */
export async function handOffStorageState(
	handoff: StorageStateHandoff,
	config: ResolvedPlaywrightOpentelemetryConfig,
	options: FixtureHandoffRetentionOptions,
): Promise<void> {
	try {
		const hasSignal =
			handoff.defaultStorageState !== undefined ||
			handoff.contexts.some((entry) => entry.storageState !== undefined);
		if (!hasSignal || !shouldRetainFixtureHandoff(config, options)) {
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
