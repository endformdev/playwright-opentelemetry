import { AsyncLocalStorage } from "node:async_hooks";
import type { FileBeforeAllHistoryEntry } from "../shared/fixture-dependencies";
import { generateSpanId } from "../shared/otel";
import type { TestTraceContext } from "./trace-context";

export interface ExecutionScope {
	traceId?: string;
	parentSpanId?: string;
	captureFetch?: boolean;
}

export interface PendingWorkerTestObservation {
	allSteps: readonly unknown[];
}

export interface WorkerPreconditionState {
	/** Unique ID for this worker process lifetime. */
	workerId: string;
	/** Number of tests that have started in this worker process. */
	testCount: number;
	/** Worker-scoped fixture names initialized by earlier tests in this worker. */
	initializedWorkerFixtures: string[];
	/** Current spec file running in this worker (resets file-level `beforeAll` history on file switch). */
	currentFile: string | undefined;
	/** Ordered history of tests and their executed `beforeAll` hooks in `currentFile`. */
	fileBeforeAllHistory: FileBeforeAllHistoryEntry[];
	/** Guards against double-counting the same `(testId, retry)` attempt. */
	lastTrackedAttemptKey: string | undefined;
	/**
	 * Previous test's step list, finalized at the start of the next test once
	 * the previous test's `After Hooks` and any `Worker Cleanup` have completed.
	 */
	pendingPreviousTest: PendingWorkerTestObservation | undefined;
}

export interface WorkerTraceState {
	activeTraceContext: TestTraceContext | undefined;
	propagateTraceHeaders: boolean;
	originalFetch: typeof fetch | undefined;
	patchedFetch: typeof fetch | undefined;
	scopeStorage: AsyncLocalStorage<ExecutionScope>;
	openSpanFinalizers: WeakMap<TestTraceContext, Set<() => void>>;
	workerPreconditions: WorkerPreconditionState;
}

// Bump the `.v2` suffix whenever `WorkerTraceState`'s shape changes so
// multiple package versions loaded in one worker never corrupt each other.
const WORKER_STATE_SYMBOL = Symbol.for(
	"playwright-opentelemetry.worker-state.v2",
);

type GlobalWithWorkerState = typeof globalThis & {
	[WORKER_STATE_SYMBOL]?: WorkerTraceState;
};

function createInitialWorkerPreconditionState(): WorkerPreconditionState {
	return {
		workerId: generateSpanId(),
		testCount: 0,
		initializedWorkerFixtures: [],
		currentFile: undefined,
		fileBeforeAllHistory: [],
		lastTrackedAttemptKey: undefined,
		pendingPreviousTest: undefined,
	};
}

export function getWorkerTraceState(): WorkerTraceState {
	const globalObject = globalThis as GlobalWithWorkerState;
	let state = globalObject[WORKER_STATE_SYMBOL];
	if (!state) {
		state = {
			activeTraceContext: undefined,
			propagateTraceHeaders: false,
			originalFetch: undefined,
			patchedFetch: undefined,
			scopeStorage: new AsyncLocalStorage<ExecutionScope>(),
			openSpanFinalizers: new WeakMap(),
			workerPreconditions: createInitialWorkerPreconditionState(),
		};
		globalObject[WORKER_STATE_SYMBOL] = state;
	}
	return state;
}

export function resetWorkerPreconditionState(): void {
	getWorkerTraceState().workerPreconditions =
		createInitialWorkerPreconditionState();
}
