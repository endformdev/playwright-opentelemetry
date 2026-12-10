import {
	generateSpanId,
	type SpanAttributeValue,
	type SpanEvent,
} from "../shared/otel";
import { getWorkerTraceState } from "./worker-trace-state";

const SPAN_KIND_NUMBERS: Record<SpanKindName, number> = {
	internal: 1,
	server: 2,
	client: 3,
	producer: 4,
	consumer: 5,
};

const SPAN_STATUS_CODE_UNSET = 0;
const SPAN_STATUS_CODE_OK = 1;
const SPAN_STATUS_CODE_ERROR = 2;

export const PLAYWRIGHT_OTEL_RUNTIME_SYMBOL = Symbol.for(
	"playwright-opentelemetry.runtime",
);

export type SpanKindName =
	| "internal"
	| "server"
	| "client"
	| "producer"
	| "consumer";

export type SpanStatusCodeName = "unset" | "ok" | "error";

export interface SpanStatusInput {
	code: SpanStatusCodeName;
	message?: string;
}

export interface WithSpanOptions {
	kind?: SpanKindName;
	attributes?: Record<string, SpanAttributeValue | undefined>;
	/**
	 * Whether Node `globalThis.fetch` calls inside this span should be captured
	 * as child HTTP spans (and receive `traceparent` headers when propagation is
	 * enabled). Defaults to inheriting the enclosing scope (`true` at root).
	 */
	captureFetch?: boolean;
}

export interface ActiveSpan {
	updateName(name: string): void;
	setAttribute(key: string, value: SpanAttributeValue | undefined): void;
	setAttributes(
		attributes: Record<string, SpanAttributeValue | undefined>,
	): void;
	addEvent(
		name: string,
		attributes?: Record<string, SpanAttributeValue | undefined>,
	): void;
	recordException(error: unknown): void;
	setStatus(status: SpanStatusInput): void;
}

export interface PlaywrightOtelRuntime {
	readonly version: 1;
	readonly withSpan: typeof withSpan;
	readonly withoutFetchCapture: typeof withoutFetchCapture;
}

type GlobalWithRuntime = typeof globalThis & {
	[PLAYWRIGHT_OTEL_RUNTIME_SYMBOL]?: PlaywrightOtelRuntime;
};

const NOOP_SPAN: ActiveSpan = Object.freeze({
	updateName() {},
	setAttribute() {},
	setAttributes() {},
	addEvent() {},
	recordException() {},
	setStatus() {},
});

/**
 * Runs `fn` inside a custom OpenTelemetry span attached to the active
 * Playwright test trace. Outside an active test trace, runs `fn` with a no-op
 * span handle and returns its result.
 */
export async function withSpan<T>(
	name: string,
	fn: (span: ActiveSpan) => T | Promise<T>,
	options?: WithSpanOptions,
): Promise<T> {
	const state = getWorkerTraceState();
	const traceContext = state.activeTraceContext;
	const outerScope = state.scopeStorage.getStore();

	if (!traceContext) {
		if (options?.captureFetch !== undefined) {
			return await state.scopeStorage.run(
				{
					parentSpanId: outerScope?.parentSpanId,
					captureFetch: options.captureFetch,
				},
				() => fn(NOOP_SPAN),
			);
		}
		return await fn(NOOP_SPAN);
	}

	const parentSpanId = outerScope?.parentSpanId ?? traceContext.rootSpanId;
	const captureFetch =
		options?.captureFetch ?? outerScope?.captureFetch ?? true;
	const spanId = generateSpanId();
	const startTime = new Date();
	const kind = SPAN_KIND_NUMBERS[options?.kind ?? "internal"];

	let spanName = name;
	const attributes: Record<string, SpanAttributeValue> = {};
	if (options?.attributes) {
		assignAttributes(attributes, options.attributes);
	}
	const events: SpanEvent[] = [];
	let status: { code: number; message?: string } = {
		code: SPAN_STATUS_CODE_UNSET,
	};
	let ended = false;
	const recordedErrors = new Set<unknown>();

	const activeSpan: ActiveSpan = {
		updateName(nextName) {
			if (ended || nextName.length === 0) return;
			spanName = nextName;
		},
		setAttribute(key, value) {
			if (ended) return;
			setSanitizedAttribute(attributes, key, value);
		},
		setAttributes(nextAttributes) {
			if (ended) return;
			assignAttributes(attributes, nextAttributes);
		},
		addEvent(eventName, eventAttributes) {
			if (ended || eventName.length === 0) return;
			const sanitized: Record<string, SpanAttributeValue> = {};
			if (eventAttributes) {
				assignAttributes(sanitized, eventAttributes);
			}
			events.push({
				name: eventName,
				time: new Date(),
				...(Object.keys(sanitized).length > 0 ? { attributes: sanitized } : {}),
			});
		},
		recordException(error) {
			if (ended) return;
			recordedErrors.add(error);
			events.push(createExceptionEvent(error));
		},
		setStatus(nextStatus) {
			if (ended || status.code === SPAN_STATUS_CODE_OK) return;
			if (nextStatus.code === "unset") return;
			if (nextStatus.code === "ok") {
				status = { code: SPAN_STATUS_CODE_OK };
				return;
			}
			status = {
				code: SPAN_STATUS_CODE_ERROR,
				...(nextStatus.message !== undefined
					? { message: nextStatus.message }
					: {}),
			};
		},
	};

	try {
		return await state.scopeStorage.run(
			{ parentSpanId: spanId, captureFetch },
			() => fn(activeSpan),
		);
	} catch (error) {
		if (!recordedErrors.has(error)) {
			activeSpan.recordException(error);
		}
		if (status.code === SPAN_STATUS_CODE_UNSET) {
			const message = errorMessage(error);
			status = {
				code: SPAN_STATUS_CODE_ERROR,
				...(message !== undefined ? { message } : {}),
			};
		}
		throw error;
	} finally {
		ended = true;
		traceContext.addSpan({
			traceId: traceContext.traceId,
			spanId,
			parentSpanId,
			name: spanName,
			kind,
			startTime,
			endTime: new Date(),
			status,
			attributes,
			events,
		});
	}
}

/**
 * Suppresses Node `globalThis.fetch` span capture and `traceparent` header
 * propagation within `fn`'s async execution context.
 */
export function withoutFetchCapture<T>(fn: () => T): T {
	const state = getWorkerTraceState();
	const outerScope = state.scopeStorage.getStore();
	return state.scopeStorage.run(
		{
			parentSpanId: outerScope?.parentSpanId,
			captureFetch: false,
		},
		fn,
	);
}

/**
 * Publishes the runtime primitives on `globalThis` so libraries running in the
 * same Playwright worker can emit spans or suppress fetch capture without a
 * runtime dependency on `playwright-opentelemetry`.
 */
export function registerPlaywrightOtelRuntime(): PlaywrightOtelRuntime {
	const globalObject = globalThis as GlobalWithRuntime;
	const existing = globalObject[PLAYWRIGHT_OTEL_RUNTIME_SYMBOL];
	if (existing && existing.version === 1) {
		return existing;
	}
	const runtime: PlaywrightOtelRuntime = Object.freeze({
		version: 1,
		withSpan,
		withoutFetchCapture,
	});
	globalObject[PLAYWRIGHT_OTEL_RUNTIME_SYMBOL] = runtime;
	return runtime;
}

registerPlaywrightOtelRuntime();

function assignAttributes(
	target: Record<string, SpanAttributeValue>,
	source: Record<string, SpanAttributeValue | undefined>,
): void {
	for (const [key, value] of Object.entries(source)) {
		setSanitizedAttribute(target, key, value);
	}
}

function setSanitizedAttribute(
	target: Record<string, SpanAttributeValue>,
	key: string,
	value: SpanAttributeValue | undefined,
): void {
	if (key.length === 0 || value === undefined || value === null) {
		return;
	}
	if (typeof value === "string" || typeof value === "boolean") {
		target[key] = value;
		return;
	}
	if (typeof value === "number") {
		if (Number.isFinite(value)) {
			target[key] = value;
		}
		return;
	}
	if (Array.isArray(value)) {
		target[key] = value.filter(
			(item): item is string => typeof item === "string",
		);
	}
}

function createExceptionEvent(error: unknown): SpanEvent {
	const attributes: Record<string, SpanAttributeValue> = {
		"exception.type": exceptionType(error),
		"exception.message": error instanceof Error ? error.message : String(error),
	};
	if (error instanceof Error && error.stack) {
		attributes["exception.stacktrace"] = error.stack;
	}
	return {
		name: "exception",
		time: new Date(),
		attributes,
	};
}

function exceptionType(error: unknown): string {
	if (error instanceof Error && error.name) {
		return error.name;
	}
	if (typeof error === "object" && error !== null) {
		const ctorName = (error as { constructor?: { name?: string } }).constructor
			?.name;
		if (ctorName) {
			return ctorName;
		}
	}
	return typeof error;
}

function errorMessage(error: unknown): string | undefined {
	if (error instanceof Error) {
		return error.message || undefined;
	}
	const text = String(error);
	return text || undefined;
}
