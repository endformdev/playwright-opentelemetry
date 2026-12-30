import { AsyncLocalStorage } from "node:async_hooks";
import type { TestTraceContext } from "./trace-context";

export interface ExecutionScope {
	traceId?: string;
	parentSpanId?: string;
	captureFetch?: boolean;
}

export interface RecordedBeforeAllHook {
	title: string;
	suitePath: string[];
}

export interface FixtureStepObservation {
	name: string;
	locationKey: string;
	count: number;
}

export interface PendingWorkerTestObservation {
	beforeFixtures: FixtureStepObservation[];
	allSteps: readonly unknown[];
	failed: boolean;
}

export interface WorkerPreconditionState {
	/** Number of tests that have started in this worker process. */
	testCount: number;
	/** Worker-scoped fixture names initialized by earlier tests in this worker. */
	initializedWorkerFixtures: string[];
	/** `beforeAll` hooks executed by earlier tests whose suites are still active. */
	activeBeforeAllHooks: RecordedBeforeAllHook[];
	/** Suite path (`[file, ...describes]`) of the most recent test in this worker. */
	previousSuitePath: string[] | undefined;
	/**
	 * Previous test's `Before Hooks` fixtures and step list, finalized at the
	 * start of the next test once the previous test's `After Hooks` and any
	 * `Worker Cleanup` have completely finished.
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
			workerPreconditions: {
				testCount: 0,
				initializedWorkerFixtures: [],
				activeBeforeAllHooks: [],
				previousSuitePath: undefined,
				pendingPreviousTest: undefined,
			},
		};
		globalObject[WORKER_STATE_SYMBOL] = state;
	}
	return state;
}

export function resetWorkerPreconditionState(): void {
	const state = getWorkerTraceState();
	state.workerPreconditions = {
		testCount: 0,
		initializedWorkerFixtures: [],
		activeBeforeAllHooks: [],
		previousSuitePath: undefined,
		pendingPreviousTest: undefined,
	};
}
