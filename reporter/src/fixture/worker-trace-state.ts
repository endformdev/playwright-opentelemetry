import { AsyncLocalStorage } from "node:async_hooks";
import type { TestTraceContext } from "./trace-context";

export interface ExecutionScope {
	parentSpanId?: string;
	captureFetch?: boolean;
}

export interface WorkerTraceState {
	activeTraceContext: TestTraceContext | undefined;
	propagateTraceHeaders: boolean;
	originalFetch: typeof fetch | undefined;
	patchedFetch: typeof fetch | undefined;
	scopeStorage: AsyncLocalStorage<ExecutionScope>;
}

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
		};
		globalObject[WORKER_STATE_SYMBOL] = state;
	}
	return state;
}
