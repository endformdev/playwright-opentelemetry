import { AsyncLocalStorage } from "node:async_hooks";
import type { TestTraceContext } from "./trace-context";

export interface ExecutionScope {
	traceId?: string;
	parentSpanId?: string;
	captureFetch?: boolean;
}

export interface WorkerTraceState {
	activeTraceContext: TestTraceContext | undefined;
	propagateTraceHeaders: boolean;
	originalFetch: typeof fetch | undefined;
	patchedFetch: typeof fetch | undefined;
	scopeStorage: AsyncLocalStorage<ExecutionScope>;
	openSpanFinalizers: WeakMap<TestTraceContext, Set<() => void>>;
}

// Bump the `.v1` suffix whenever `WorkerTraceState`'s shape changes so
// multiple package versions loaded in one worker never corrupt each other.
const WORKER_STATE_SYMBOL = Symbol.for(
	"playwright-opentelemetry.worker-state.v1",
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
		};
		globalObject[WORKER_STATE_SYMBOL] = state;
	}
	return state;
}
