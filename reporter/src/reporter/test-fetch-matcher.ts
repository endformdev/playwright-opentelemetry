import { generateSpanId, type Span } from "../shared/otel";
import {
	ABANDONED_TEST_FETCH_MESSAGE,
	type CapturedTestFetch,
	testFetchHttpAttributes,
} from "../shared/test-fetches";
import {
	ATTR_CODE_COLUMN_NUMBER,
	ATTR_CODE_FILE_PATH,
	ATTR_CODE_LINE_NUMBER,
} from "./otel-attributes";
import { ATTR_TEST_PHASE } from "./reporter-attributes";

const SPAN_KIND_CLIENT = 3;
const SPAN_STATUS_CODE_UNSET = 0;
const SPAN_STATUS_CODE_ERROR = 2;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/i;

/**
 * Playwright step categories that execute user, hook, or fixture JavaScript
 * blocks and can therefore enclose a Node `globalThis.fetch` call.
 *
 * Excludes leaf Playwright calls (`pw:api`, `expect`, `test.attach`) so a
 * concurrent `Promise.all([page.goto(...), fetch(...)])` does not falsely
 * parent a sibling `fetch` under a browser action or assertion.
 */
const ENCLOSING_STEP_CATEGORIES = new Set(["hook", "fixture", "test.step"]);

export interface StepWindow {
	spanId: string;
	parentSpanId?: string;
	phase?: "before" | "after";
	startMs: number;
	endMs: number;
	depth: number;
	order: number;
}

export function isEnclosingStepCategory(category: string): boolean {
	return ENCLOSING_STEP_CATEGORIES.has(category);
}

/**
 * Finds the most specific enclosing Playwright step for a Node `fetch()` call.
 *
 * - For zero-duration fetches (`fetchStartMs === fetchEndMs`), requires strict
 *   interior containment (`step.startMs < t && t < step.endMs`) so a fast
 *   test-body fetch that lands on the exact millisecond a hook or step begins
 *   or ends is never misattributed to that adjacent hook or step.
 * - For positive-duration fetches:
 *   1. Full containment (`step.startMs <= fetchStartMs && fetchEndMs <= step.endMs`).
 *   2. Top-level fallback when no step fully contains the fetch (for unawaited
 *      fetches that outlive their enclosing step tree): started inside
 *      (`step.startMs <= fetchStartMs && fetchStartMs < step.endMs`).
 * - When multiple candidates match and do not form a single ancestor-descendant
 *   chain (e.g. concurrent `Promise.all([stepA, stepB])`), falls back to their
 *   lowest common ancestor (or `undefined` -> root test span) instead of
 *   guessing between concurrent siblings.
 */
export function findEnclosingStep(
	steps: readonly StepWindow[],
	fetchStartMs: number,
	fetchEndMs: number,
): StepWindow | undefined {
	const endMs = Math.max(fetchStartMs, fetchEndMs);
	const byId = new Map(steps.map((step) => [step.spanId, step]));

	if (endMs === fetchStartMs) {
		const strictlyContained = steps.filter(
			(step) => step.startMs < fetchStartMs && fetchStartMs < step.endMs,
		);
		return resolveUniqueOrCommonAncestor(strictlyContained, byId);
	}

	const contained = steps.filter(
		(step) => step.startMs <= fetchStartMs && endMs <= step.endMs,
	);
	if (contained.length > 0) {
		return resolveUniqueOrCommonAncestor(contained, byId);
	}

	const startedInside = steps.filter(
		(step) => step.startMs <= fetchStartMs && fetchStartMs < step.endMs,
	);
	if (startedInside.length > 0) {
		return resolveUniqueOrCommonAncestor(startedInside, byId);
	}

	return undefined;
}

function resolveUniqueOrCommonAncestor(
	candidates: readonly StepWindow[],
	byId: ReadonlyMap<string, StepWindow>,
): StepWindow | undefined {
	if (candidates.length === 0) {
		return undefined;
	}
	if (candidates.length === 1) {
		return candidates[0];
	}

	const chains = candidates.map((step) => ancestorChain(step, byId));
	const deepest = [...candidates].sort((a, b) =>
		b.depth !== a.depth ? b.depth - a.depth : b.order - a.order,
	)[0];
	const deepestAncestors = new Set(
		ancestorChain(deepest, byId).map((step) => step.spanId),
	);
	if (candidates.every((candidate) => deepestAncestors.has(candidate.spanId))) {
		return deepest;
	}

	// Concurrent non-nested candidates: return their lowest common ancestor
	// (or undefined so the caller falls back to the root test span).
	let lca: StepWindow | undefined;
	const minLength = Math.min(...chains.map((chain) => chain.length));
	for (let index = 0; index < minLength; index++) {
		const step = chains[0][index];
		if (chains.every((chain) => chain[index].spanId === step.spanId)) {
			lca = step;
		} else {
			break;
		}
	}
	return lca;
}

/** Outermost-first ancestor chain ending with `step`. */
function ancestorChain(
	step: StepWindow,
	byId: ReadonlyMap<string, StepWindow>,
): StepWindow[] {
	const chain: StepWindow[] = [];
	const seen = new Set<string>();
	for (
		let current: StepWindow | undefined = step;
		current && !seen.has(current.spanId);
		current = current.parentSpanId ? byId.get(current.parentSpanId) : undefined
	) {
		seen.add(current.spanId);
		chain.unshift(current);
	}
	return chain;
}

export function testFetchSpan(
	captured: CapturedTestFetch,
	options: {
		traceId: string;
		rootSpanId: string;
		steps: readonly StepWindow[];
		relativeFile: (file: string) => string;
	},
): Span {
	const startTime = new Date(captured.startTime);
	const parsedEndTime = captured.endTime
		? new Date(captured.endTime)
		: startTime;
	const endTime =
		Number.isNaN(parsedEndTime.getTime()) || parsedEndTime < startTime
			? startTime
			: parsedEndTime;

	const enclosingStep = findEnclosingStep(
		options.steps,
		startTime.getTime(),
		endTime.getTime(),
	);
	const explicitParentSpanId = validSpanId(captured.parentSpanId);
	const parentSpanId =
		explicitParentSpanId ?? enclosingStep?.spanId ?? options.rootSpanId;

	const attributes = testFetchHttpAttributes({
		method: captured.method,
		url: captured.url,
		statusCode: captured.statusCode,
		responseHeaders: captured.responseHeaders,
		errorType: captured.errorType,
	});
	if (enclosingStep?.phase) {
		attributes[ATTR_TEST_PHASE] = enclosingStep.phase;
	}
	if (captured.location) {
		attributes[ATTR_CODE_FILE_PATH] = options.relativeFile(
			captured.location.file,
		);
		attributes[ATTR_CODE_LINE_NUMBER] = captured.location.line;
		attributes[ATTR_CODE_COLUMN_NUMBER] = captured.location.column;
	}

	const unsettled =
		captured.abandoned === true ||
		(captured.endTime === undefined &&
			captured.statusCode === undefined &&
			captured.errorType === undefined);
	const failed =
		unsettled ||
		captured.errorType !== undefined ||
		(captured.statusCode !== undefined && captured.statusCode >= 400);
	const message =
		captured.errorMessage ??
		(unsettled ? ABANDONED_TEST_FETCH_MESSAGE : undefined);

	return {
		traceId: options.traceId,
		spanId: validSpanId(captured.spanId) ?? generateSpanId(),
		parentSpanId,
		name: `HTTP ${captured.method}`,
		kind: SPAN_KIND_CLIENT,
		startTime,
		endTime,
		status: failed
			? {
					code: SPAN_STATUS_CODE_ERROR,
					...(message !== undefined ? { message } : {}),
				}
			: { code: SPAN_STATUS_CODE_UNSET },
		attributes,
		events: [],
	};
}

function validSpanId(value: string | undefined): string | undefined {
	return typeof value === "string" && SPAN_ID_PATTERN.test(value)
		? value
		: undefined;
}
