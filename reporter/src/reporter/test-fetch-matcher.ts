import { generateSpanId, type Span } from "../shared/otel";
import {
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
	category: string;
	title: string;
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
 * Tier 1: Full containment with +1ms end-boundary tolerance for Playwright's
 *         monotonic duration rounding (`floor(start) + round(end - start)` can
 *         be 1ms less than `floor(end)`), excluding calls that begin right at a
 *         positive-duration step's trailing boundary and extend past it.
 * Tier 2: Start strictly inside the step (`step.startMs <= fetchStartMs &&
 *         fetchStartMs < step.endMs`), for unawaited fetches that outlive the
 *         step that started them.
 */
export function findEnclosingStep(
	steps: readonly StepWindow[],
	fetchStartMs: number,
	fetchEndMs: number,
): StepWindow | undefined {
	const endMs = Math.max(fetchStartMs, fetchEndMs);

	const contained = steps.filter(
		(step) =>
			step.startMs <= fetchStartMs &&
			fetchStartMs <= step.endMs &&
			endMs <= step.endMs + 1 &&
			!(fetchStartMs === step.endMs && endMs > step.endMs),
	);
	if (contained.length > 0) {
		return pickBestStep(contained, fetchStartMs, endMs);
	}

	const startedInside = steps.filter(
		(step) => step.startMs <= fetchStartMs && fetchStartMs < step.endMs,
	);
	if (startedInside.length > 0) {
		return pickBestStep(startedInside, fetchStartMs, endMs);
	}

	return undefined;
}

function pickBestStep(
	candidates: readonly StepWindow[],
	fetchStartMs: number,
	fetchEndMs: number,
): StepWindow {
	return [...candidates].sort((a, b) => {
		// Prefer steps where the fetch did not start right on a positive-duration
		// step's trailing edge (e.g. a 0ms fetch at the boundary between steps).
		const aTrailing = a.endMs > a.startMs && fetchStartMs === a.endMs ? 1 : 0;
		const bTrailing = b.endMs > b.startMs && fetchStartMs === b.endMs ? 1 : 0;
		if (aTrailing !== bTrailing) {
			return aTrailing - bTrailing;
		}
		// Prefer deeper (more specific) nested steps.
		if (a.depth !== b.depth) {
			return b.depth - a.depth;
		}
		// At the same depth, prefer exact end containment over +1ms rounding.
		const aExactEnd = fetchEndMs <= a.endMs ? 0 : 1;
		const bExactEnd = fetchEndMs <= b.endMs ? 0 : 1;
		if (aExactEnd !== bExactEnd) {
			return aExactEnd - bExactEnd;
		}
		// Prefer the narrower time window (e.g. concurrent sibling steps).
		const aDuration = a.endMs - a.startMs;
		const bDuration = b.endMs - b.startMs;
		if (aDuration !== bDuration) {
			return aDuration - bDuration;
		}
		if (a.startMs !== b.startMs) {
			return b.startMs - a.startMs;
		}
		return b.order - a.order;
	})[0];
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

	const failed =
		captured.errorType !== undefined ||
		(captured.statusCode !== undefined && captured.statusCode >= 400);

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
					...(captured.errorMessage !== undefined
						? { message: captured.errorMessage }
						: {}),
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
