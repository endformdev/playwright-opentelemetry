import path from "node:path";
import type { TestStep } from "@playwright/test/reporter";
import type {
	BrowserContextCallKind,
	BrowserContextLocation,
	CapturedBrowserContextStorageState,
	SanitizedStorageState,
} from "../shared/storage-state";

// Both wrapper timestamps and Playwright's step timestamps use the worker's
// `Date.now()`, and the wrapper call always encloses the Playwright step. A
// small tolerance absorbs millisecond rounding in `step.duration`.
const ENCLOSURE_TOLERANCE_MS = 2;
// Two concurrent calls whose settlement timestamps are within this window of
// the step's end time cannot be reliably distinguished by timing alone.
const TIE_TOLERANCE_MS = 2;
// Max line distance between an `await Promise.all([` / `await browser` line and
// a nested `.newContext(` / `.newPage(` call inside the same expression.
const MAX_MULTILINE_EXPR_OFFSET = 20;

/**
 * Recognises Playwright API steps that may create a browser context with
 * `storageState`: `Create context` (`browser.newContext()`) and `Create page`
 * (`browser.newPage()`, which creates a private context in one step).
 */
export function contextStepKind(
	step: TestStep,
): BrowserContextCallKind | undefined {
	if (step.category !== "pw:api") {
		return undefined;
	}
	if (step.title === "Create context") {
		return "context";
	}
	if (step.title === "Create page") {
		return "page";
	}
	return undefined;
}

/**
 * Pairs custom `Create context` / `Create page` steps with the sanitized
 * `storageState` recorded for `browser.newContext()` / `browser.newPage()`.
 */
export class StorageStateMatcher {
	private readonly unclaimed: CapturedBrowserContextStorageState[];

	constructor(
		contexts: CapturedBrowserContextStorageState[],
		private readonly rootDir: string | undefined,
	) {
		this.unclaimed = contexts.filter((entry) => !entry.failedBeforeRpc);
	}

	take(
		step: TestStep,
		kind: BrowserContextCallKind,
	): CapturedBrowserContextStorageState | undefined {
		// Internal fixture steps (such as `Before Hooks > Fixture "context" >
		// Create context`) have no user step location and must not claim a
		// user call record.
		if (!step.location) {
			return undefined;
		}

		const stepFile = withForwardSlashes(
			this.rootDir
				? path.relative(this.rootDir, step.location.file)
				: step.location.file,
		);
		const stepLine = step.location.line;
		const stepColumn = step.location.column;
		const stepFailed = Boolean(step.error);
		const stepStartMs = step.startTime.getTime();
		const stepEndMs = stepStartMs + step.duration;

		const eligible = this.unclaimed.filter((entry) => {
			if (entry.kind !== kind) {
				return false;
			}
			if (entry.failed !== undefined && entry.failed !== stepFailed) {
				return false;
			}
			// The wrapper call must enclose the Playwright step: it begins
			// before the step starts and settles after the step ends.
			if (
				entry.startTimeMs !== undefined &&
				entry.startTimeMs > stepStartMs + ENCLOSURE_TOLERANCE_MS
			) {
				return false;
			}
			if (
				entry.endTimeMs !== undefined &&
				entry.endTimeMs < stepEndMs - ENCLOSURE_TOLERANCE_MS
			) {
				return false;
			}
			return true;
		});

		if (eligible.length === 0) {
			return undefined;
		}

		const candidates = pickTightestLocationTier(
			eligible,
			stepFile,
			stepLine,
			stepColumn,
		);
		if (candidates.length === 0) {
			return undefined;
		}

		// When multiple concurrent calls share a location (for example inside
		// `Promise.all([helper(browser, file), helper(browser, inline)])`),
		// pair by closest settlement timestamp, and omit rather than guess when
		// candidates with different `storageState` values tie within tolerance.
		const match = pickUnambiguousMatch(candidates, stepEndMs);
		if (!match) {
			return undefined;
		}
		const index = this.unclaimed.indexOf(match);
		if (index !== -1) {
			this.unclaimed.splice(index, 1);
		}
		return match;
	}
}

function pickTightestLocationTier(
	eligible: CapturedBrowserContextStorageState[],
	stepFile: string,
	stepLine: number,
	stepColumn: number,
): CapturedBrowserContextStorageState[] {
	// Tier 1: exact file:line:column on the innermost call frame.
	const exact = eligible.filter((entry) => {
		const frame = entry.frames?.[0];
		return (
			frame !== undefined &&
			frame.file === stepFile &&
			frame.line === stepLine &&
			frame.column === stepColumn
		);
	});
	if (exact.length > 0) {
		return exact;
	}

	// Tier 2: same file:line on the innermost call frame (handles V8's async
	// `await` column vs synchronous `.newContext(` / `.newPage(` column).
	const sameLine = eligible.filter((entry) => {
		const frame = entry.frames?.[0];
		return (
			frame !== undefined && frame.file === stepFile && frame.line === stepLine
		);
	});
	if (sameLine.length > 0) {
		return sameLine;
	}

	// Tier 3: any outer user caller frame matches file:line (handles helpers
	// that return `browser.newContext(...)` without `await`).
	const callerFrame = eligible.filter((entry) =>
		entry.frames?.some(
			(frame, index) =>
				index > 0 && frame.file === stepFile && frame.line === stepLine,
		),
	);
	if (callerFrame.length > 0) {
		return callerFrame;
	}

	// Tier 4: same file where the step's `await` line precedes a call inside
	// a multi-line expression (e.g. multi-line `await Promise.all([...])` or
	// `.newContext(` on a continuation line).
	return eligible.filter((entry) => {
		const frame = firstFrameInFile(entry.frames, stepFile);
		if (!frame) {
			return false;
		}
		const lineDelta = frame.line - stepLine;
		return lineDelta >= 0 && lineDelta <= MAX_MULTILINE_EXPR_OFFSET;
	});
}

function firstFrameInFile(
	frames: BrowserContextLocation[] | undefined,
	file: string,
): BrowserContextLocation | undefined {
	return frames?.find((frame) => frame.file === file);
}

function pickUnambiguousMatch(
	candidates: CapturedBrowserContextStorageState[],
	stepEndMs: number,
): CapturedBrowserContextStorageState | undefined {
	if (candidates.length === 1) {
		return candidates[0];
	}

	const scored = candidates.map((entry) => ({
		entry,
		endDiff:
			entry.endTimeMs === undefined
				? Number.POSITIVE_INFINITY
				: Math.abs(entry.endTimeMs - stepEndMs),
	}));
	scored.sort((a, b) => a.endDiff - b.endDiff);

	const best = scored[0];
	// Without timestamps (for example synthetic entries in tests), preserve
	// sequential order only when all candidates agree or when they carry no
	// timestamps at all.
	if (!Number.isFinite(best.endDiff)) {
		return candidates[0];
	}

	const nearTies = scored.filter(
		(item) => item.endDiff <= best.endDiff + TIE_TOLERANCE_MS,
	);
	if (
		nearTies.some(
			(item) =>
				!sameSanitizedStorageState(
					item.entry.storageState,
					best.entry.storageState,
				),
		)
	) {
		return undefined;
	}

	return best.entry;
}

function sameSanitizedStorageState(
	a: SanitizedStorageState | undefined,
	b: SanitizedStorageState | undefined,
): boolean {
	if (a === b) {
		return true;
	}
	if (!a || !b || a.kind !== b.kind) {
		return false;
	}
	if (a.kind === "empty" && b.kind === "empty") {
		return true;
	}
	if (a.kind === "path" && b.kind === "path") {
		return a.path === b.path;
	}
	if (a.kind === "inline" && b.kind === "inline") {
		return (
			a.cookieCount === b.cookieCount &&
			a.origins.length === b.origins.length &&
			a.origins.every((origin, index) => origin === b.origins[index])
		);
	}
	return false;
}

function withForwardSlashes(file: string): string {
	return file.replace(/\\/g, "/");
}
