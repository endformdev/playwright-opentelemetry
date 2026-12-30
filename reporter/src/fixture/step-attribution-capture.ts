import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import type { Browser, BrowserContext, TestInfo } from "@playwright/test";
import type { ResolvedPlaywrightOpentelemetryConfig } from "../shared/config";
import { filterRetainedDestinations } from "../shared/destinations";
import {
	type FixtureHandoffTestInfo,
	STEP_ATTRIBUTION_HANDOFF_FILE,
	writeFixtureHandoffFile,
} from "../shared/fixture-handoff";
import {
	type PlaywrightTraceOption,
	shouldRetainPlaywrightTrace,
} from "../shared/playwright-trace";
import {
	BROWSER_CONTEXT_WRAPPER_FILE,
	type RecordedStepAttribution,
	STEP_ATTRIBUTION_ATTACHMENT_NAME,
	type StepAttributionHandoff,
	type StepAttributionLocation,
} from "../shared/step-attribution";
import {
	parseServerCall,
	type ServerCall,
	type ServerInstrumentation,
	type ServerListener,
	serverInstrumentationOf,
} from "./action-capture";
import type { BrowserPageTracker } from "./browser-page-tracker";

type AnyFunction = Function;

interface PendingStepEntry {
	kind: "call" | "new-context";
	type?: string;
	method?: string;
	contextId?: string;
	contextGuid?: string;
	pageId?: string;
	pageGuid?: string;
	location?: StepAttributionLocation;
	failed?: boolean;
}

interface BrowserContextRecording {
	rootDir: string;
	onNewContextStart(
		location: StepAttributionLocation | undefined,
	): PendingStepEntry;
	onNewContextResolved(entry: PendingStepEntry, context: BrowserContext): void;
	onNewContextFailed(entry: PendingStepEntry): void;
}

interface BrowserContextCaptureState {
	/** Active test's recording. A worker runs one test at a time. */
	recording?: BrowserContextRecording;
	/** Guard against re-entrant `newContext()` calls. */
	depth: number;
}

// Shared on globalThis so ESM and CJS builds of this module share one state.
const STATE_KEY = Symbol.for(
	"playwright-opentelemetry.browser-context-capture",
);
const WRAPPED = Symbol.for("playwright-opentelemetry.browser-context-wrapper");
const state = ((globalThis as { [STATE_KEY]?: BrowserContextCaptureState })[
	STATE_KEY
] ??= {
	depth: 0,
});

/**
 * Wraps `Browser.newContext` without altering where Playwright says the
 * `Create context` step came from. Playwright skips frames of Node's own
 * modules (`node:*`), so compiling the wrapper with a `node:` file name keeps
 * `Create context` pointing at the user's call site.
 */
const createWrapper = vm.compileFunction(
	`return function (...args) {
	const call = begin();
	let result;
	try {
		result = Reflect.apply(original, this, args);
	} catch (error) {
		end(call, undefined, true);
		throw error;
	}
	return end(call, result, false);
};`,
	["original", "begin", "end"],
	{ filename: BROWSER_CONTEXT_WRAPPER_FILE },
) as <Call>(
	original: AnyFunction,
	begin: () => Call,
	end: (call: Call, result: unknown, threwSync: boolean) => unknown,
) => AnyFunction;

/**
 * Wraps `browser.newContext` (on the `Browser` prototype when available) so
 * each test can link every `Create context` step to its `browser.context.id`.
 * Does nothing while no test recording is active.
 */
export function captureBrowserNewContext(browser: Browser): void {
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
		// Context creation attribution degrades gracefully; never affect the test.
	}
}

export function resetBrowserContextCaptureForTest(): void {
	state.recording = undefined;
	state.depth = 0;
}

interface ActiveNewContextCall {
	recording: BrowserContextRecording;
	entry: PendingStepEntry;
}

function beginNewContext(): ActiveNewContextCall | undefined {
	state.depth++;
	const recording = state.recording;
	if (state.depth > 1 || !recording) {
		return undefined;
	}
	try {
		const location = callSite(recording.rootDir);
		const entry = recording.onNewContextStart(location);
		return { recording, entry };
	} catch {
		return undefined;
	}
}

function endNewContext(
	call: ActiveNewContextCall | undefined,
	result: unknown,
	threwSync: boolean,
): unknown {
	state.depth--;
	if (!call) {
		return result;
	}
	if (threwSync || !isPromiseLike(result)) {
		call.recording.onNewContextFailed(call.entry);
		return result;
	}
	return result.then(
		(context) => {
			try {
				call.recording.onNewContextResolved(
					call.entry,
					context as BrowserContext,
				);
			} catch {
				// Never fail or alter the returned BrowserContext.
			}
			return context;
		},
		(error: unknown) => {
			call.recording.onNewContextFailed(call.entry);
			throw error;
		},
	);
}

/** Playwright awaits its instrumentation listeners in turn, so never block. */
const DONE = Promise.resolve();

/**
 * Records `browser.context.id` and `browser.page.id` for Playwright API and
 * expect calls via in-process server instrumentation (`onBeforeCall` /
 * `onAfterCall`), plus `browser.newContext()` call sites via an invisible
 * wrapper. Degrades gracefully when server instrumentation is unavailable
 * (e.g. remote browsers or incompatible Playwright versions).
 */
export class StepAttributionCapture {
	private readonly contexts = new Set<BrowserContext>();
	private readonly listeners: Array<{
		instrumentation: ServerInstrumentation;
		listener: ServerListener;
	}> = [];
	private readonly entries: PendingStepEntry[] = [];
	private readonly openNewPageCalls = new Map<string, PendingStepEntry>();
	private readonly previousRecording: BrowserContextRecording | undefined;
	private readonly recording: BrowserContextRecording;
	private defaultContextId: string | undefined;
	private stopped = false;
	private unsupported = false;

	constructor(
		private readonly options: {
			rootDir: string;
			browserPageTracker: BrowserPageTracker;
			onContextDiscovered?: (context: BrowserContext) => void;
		},
	) {
		this.recording = {
			rootDir: options.rootDir,
			onNewContextStart: (location) => {
				const entry: PendingStepEntry = {
					kind: "new-context",
					location,
				};
				this.entries.push(entry);
				return entry;
			},
			onNewContextResolved: (entry, context) => {
				if (this.stopped) {
					return;
				}
				entry.contextId =
					this.options.browserPageTracker.registerContext(context);
				this.addContext(context);
				this.options.onContextDiscovered?.(context);
			},
			onNewContextFailed: (entry) => {
				entry.failed = true;
			},
		};
		this.previousRecording = state.recording;
		state.recording = this.recording;
	}

	/**
	 * Marks `context` as Playwright's default `context` fixture for this test so
	 * the reporter can stamp `browser.context.id` on the `Fixture "context"` step.
	 */
	setDefaultContext(context: BrowserContext): void {
		if (this.stopped) {
			return;
		}
		this.addContext(context);
		this.defaultContextId =
			this.options.browserPageTracker.registerContext(context);
	}

	addContext(context: BrowserContext): void {
		if (this.stopped || this.contexts.has(context)) {
			return;
		}
		this.contexts.add(context);
		const contextId = this.options.browserPageTracker.registerContext(context);
		if (this.unsupported) {
			return;
		}
		try {
			const instrumentation = serverInstrumentationOf(context);
			if (!instrumentation) {
				return;
			}
			const listener = this.createListener(contextId);
			instrumentation.server.addListener(listener, instrumentation.context);
			this.listeners.push({
				instrumentation: instrumentation.server,
				listener,
			});
		} catch {
			// Step attribution is best-effort; never fail or block the test.
		}
	}

	/**
	 * Stops recording, removes server listeners, and resolves all recorded
	 * entries into a serializable handoff payload.
	 */
	stop(): StepAttributionHandoff {
		if (!this.stopped) {
			this.stopped = true;
			if (state.recording === this.recording) {
				state.recording = this.previousRecording;
			}
			this.removeListeners();
			this.openNewPageCalls.clear();
		}

		const calls: RecordedStepAttribution[] = [];
		for (const entry of this.entries) {
			if (entry.failed) {
				continue;
			}
			const pageId =
				entry.pageId ??
				(entry.pageGuid
					? this.options.browserPageTracker.pageIdForGuid(entry.pageGuid)
					: undefined);
			const contextId =
				entry.contextId ??
				(entry.contextGuid
					? this.options.browserPageTracker.contextIdForGuid(entry.contextGuid)
					: undefined) ??
				(entry.pageGuid
					? this.options.browserPageTracker.contextIdForPageGuid(entry.pageGuid)
					: undefined);

			if (!contextId && !pageId) {
				continue;
			}

			calls.push({
				kind: entry.kind,
				...(entry.type ? { type: entry.type } : {}),
				...(entry.method ? { method: entry.method } : {}),
				...(contextId ? { contextId } : {}),
				...(pageId ? { pageId } : {}),
				...(entry.location ? { location: entry.location } : {}),
			});
		}

		return {
			...(this.defaultContextId
				? { defaultContextId: this.defaultContextId }
				: {}),
			calls,
		};
	}

	private createListener(contextId: string): ServerListener {
		const listen =
			(handle: (call: ServerCall) => void) =>
			(...args: unknown[]): Promise<void> => {
				try {
					const call = parseServerCall(args);
					if (call) {
						handle(call);
					} else {
						this.giveUp();
					}
				} catch {
					// Never let a test fail or wait over instrumentation.
				}
				return DONE;
			};

		return {
			onBeforeCall: listen((call) => {
				this.recordBeforeCall(call, contextId);
			}),
			onAfterCall: listen((call) => {
				this.recordAfterCall(call);
			}),
		};
	}

	private recordBeforeCall(call: ServerCall, contextId: string): void {
		if (call.internal) {
			return;
		}
		if (call.location && isInternalFixtureFile(call.location.file)) {
			return;
		}

		const location = call.location
			? normalizeLocation(call.location, this.options.rootDir)
			: undefined;
		const contextGuid =
			typeof call.sdkObject.attribution.context?.guid === "string"
				? call.sdkObject.attribution.context.guid
				: undefined;
		const pageGuid =
			typeof call.sdkObject.attribution.page?.guid === "string"
				? call.sdkObject.attribution.page.guid
				: undefined;

		const entry: PendingStepEntry = {
			kind: "call",
			type: call.type,
			method: call.method,
			contextId,
			contextGuid,
			pageGuid,
			location,
		};
		this.entries.push(entry);

		if (
			call.method === "newPage" &&
			(call.type === "BrowserContext" || call.type === undefined)
		) {
			this.openNewPageCalls.set(call.id, entry);
		}
	}

	private recordAfterCall(call: ServerCall): void {
		const entry = this.openNewPageCalls.get(call.id);
		if (!entry) {
			return;
		}
		this.openNewPageCalls.delete(call.id);
		if (!call.failed && call.resultPageGuid) {
			entry.pageGuid ??= call.resultPageGuid;
		}
	}

	private removeListeners(): void {
		for (const { instrumentation, listener } of this.listeners.splice(0)) {
			try {
				instrumentation.removeListener(listener);
			} catch {
				// The browser may already be gone.
			}
		}
	}

	private giveUp(): void {
		if (this.unsupported) {
			return;
		}
		this.unsupported = true;
		this.removeListeners();
	}
}

type HandOffStepAttributionOptions = {
	trace: PlaywrightTraceOption | undefined;
	testInfo: FixtureHandoffTestInfo &
		Pick<TestInfo, "attach" | "expectedStatus" | "status">;
};

/**
 * Hands the recorded step attributions to the reporter when the test trace is
 * retained. Never rejects.
 */
export async function handOffStepAttribution(
	handoff: StepAttributionHandoff,
	config: ResolvedPlaywrightOpentelemetryConfig,
	options: HandOffStepAttributionOptions,
): Promise<void> {
	try {
		if (!handoff.defaultContextId && handoff.calls.length === 0) {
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
			await options.testInfo.attach(STEP_ATTRIBUTION_ATTACHMENT_NAME, {
				body,
				contentType: "application/json",
			});
			return;
		}
		await writeFixtureHandoffFile(
			options.testInfo,
			STEP_ATTRIBUTION_HANDOFF_FILE,
			body,
		);
	} catch (error) {
		console.warn(
			`Failed to store step attribution: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

const STACK_FRAME_LOCATION = /^\s*at (?:.*? \()?(.+?):(\d+):(\d+)\)?$/;
const PLAYWRIGHT_PACKAGE_FILE =
	/[/\\]node_modules[/\\](?:playwright|playwright-core|@playwright[/\\]test)[/\\]/;

const INTERNAL_FIXTURE_FILE_PATTERNS = [
	/(?:^|\/)dist\/playwright-opentelemetry-fixture-[^/]+\.(?:mjs|cjs|js)$/,
	/(?:^|\/)dist\/fixture\.(?:mjs|cjs|js)$/,
	/(?:^|\/)dist\/fixture\/index\.(?:mjs|cjs|js)$/,
	/(?:^|\/)src\/fixture\/(?:playwright-opentelemetry-fixture|browser-context-capture|screencast-capture|api-request-capture|step-attribution-capture)\.ts$/,
] as const;

function isInternalFixtureFile(filePath: string): boolean {
	const normalized = filePath.replace(/\\/g, "/");
	return INTERNAL_FIXTURE_FILE_PATTERNS.some((pattern) =>
		pattern.test(normalized),
	);
}

function normalizeLocation(
	location: StepAttributionLocation,
	rootDir: string,
): StepAttributionLocation | undefined {
	let file = location.file;
	if (file.startsWith("file://")) {
		try {
			file = fileURLToPath(file);
		} catch {
			return undefined;
		}
	}
	if (!path.isAbsolute(file) || PLAYWRIGHT_PACKAGE_FILE.test(file)) {
		return undefined;
	}
	return {
		file: path.relative(rootDir, file).replace(/\\/g, "/"),
		line: location.line,
		column: location.column,
	};
}

/**
 * Where `browser.newContext()` was called from: the first frame below the
 * wrapper that Playwright would also take as the `Create context` step's
 * location. Returns undefined when called from inside Playwright itself (e.g.
 * the built-in `context` fixture).
 */
function callSite(rootDir: string): StepAttributionLocation | undefined {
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
		const normalized = normalizeLocation(
			{
				file: match[1],
				line: Number(match[2]),
				column: Number(match[3]),
			},
			rootDir,
		);
		if (normalized) {
			return normalized;
		}
	}
	return undefined;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

function isWrapped(method: AnyFunction): boolean {
	return (method as { [WRAPPED]?: boolean })[WRAPPED] === true;
}

function markWrapped(wrapper: AnyFunction): AnyFunction {
	(wrapper as { [WRAPPED]?: boolean })[WRAPPED] = true;
	return wrapper;
}
