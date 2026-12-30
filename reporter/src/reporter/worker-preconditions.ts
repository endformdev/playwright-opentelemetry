import type {
	Suite,
	TestCase,
	TestResult,
	TestStep,
} from "@playwright/test/reporter";
import {
	analyzeFixtureSteps,
	dedupeStrings,
	type ExecutedBeforeAllHook,
	type FileBeforeAllHistoryEntry,
	type FixtureDependenciesHandoff,
	type FixtureStepNode,
	hookIdentityKey,
	normalizeFilePath,
} from "../shared/fixture-dependencies";

interface TrackedWorkerState {
	testCount: number;
	initializedWorkerFixtures: string[];
	activeSuites: Suite[];
	activeBeforeAllBySuite: Map<Suite, ExecutedBeforeAllHook[]>;
	seenTestIds: Set<string>;
	/** Whether this worker state has been bound to a unique `workerId` handoff. */
	hasWorkerId: boolean;
	/** End time (ms since epoch) of the most recent test on this worker state. */
	lastTestEndTimeMs: number | undefined;
}

export interface ResolvedTestPreconditions {
	declaredFixtures?: string[];
	reusedWorkerFixtures: string[];
	reusedBeforeAllHooks: string[];
	workerTestIndex?: number;
}

/**
 * Tracks per-worker live fixtures and per-`Suite` active `beforeAll` hooks in
 * the reporter.
 *
 * - Keys worker state by `handoff.workerId` when available (preventing
 *   cross-shard `workerIndex` collisions in `merge-reports`), while aliasing
 *   `result.workerIndex` to the same state so a subsequent test without a
 *   handoff (e.g. a throwing `beforeAll`) continues from the right count and
 *   live fixture set.
 * - Adopts an unbound no-handoff `workerIndex` state when a subsequent test on
 *   that worker arrives with its first `workerId` (e.g. after a `beforeAll`
 *   skip modifier skipped test #1 before `testTraceContext` ran), while
 *   resetting overlapping concurrent shard timestamps on the `workerIndex`
 *   fallback path.
 * - Attributes `beforeAll` hooks to real Playwright `Suite` objects (by object
 *   identity, not title path) using each suite's `location`, descendant bounds,
 *   and execution order.
 */
export class ReporterWorkerPreconditionTracker {
	private statesByWorkerId = new Map<string, TrackedWorkerState>();
	private statesByWorkerIndex = new Map<number, TrackedWorkerState>();
	private suitesByTestId = new Map<string, Suite[]>();

	observe(
		test: TestCase,
		result: TestResult,
		handoff: FixtureDependenciesHandoff | undefined,
	): ResolvedTestPreconditions {
		const suites = getAncestorSuites(test);
		this.suitesByTestId.set(test.id, suites);

		const steps = result.steps ?? [];
		// A statically skipped test never runs `Before Hooks` (or `beforeAll`),
		// so don't let it mark newly entered suites as active or advance worker state.
		if (
			result.status === "skipped" &&
			!handoff &&
			!steps.some(
				(step) => step.category === "hook" && step.title === "Before Hooks",
			)
		) {
			return {
				declaredFixtures: undefined,
				reusedWorkerFixtures: [],
				reusedBeforeAllHooks: [],
				workerTestIndex: undefined,
			};
		}

		const stepAnalysis = analyzeFixtureSteps(toReporterStepNodes(steps));

		const hasWorkerIndex =
			typeof result.workerIndex === "number" && result.workerIndex >= 0;

		const resolved = this.resolveWorkerState(handoff, result, hasWorkerIndex);
		if (!resolved) {
			return {
				declaredFixtures: handoff?.declaredFixtures,
				reusedWorkerFixtures:
					handoff && handoff.workerStepInspectionAvailable
						? handoff.reusedWorkerFixtures
						: [],
				reusedBeforeAllHooks: [],
				workerTestIndex: handoff?.workerTestIndex,
			};
		}

		const { state, adoptedPriorUnobserved } = resolved;

		// Replay any earlier tests in the same file on this worker whose
		// handoffs were skipped (e.g. passing tests under `attachFixtureData`
		// + `retain-on-failure`).
		if (handoff?.priorFileBeforeAllHistory?.length) {
			for (const entry of unseenHistorySuffix(
				handoff.priorFileBeforeAllHistory,
				state.seenTestIds,
			)) {
				const entrySuites = this.suitesByTestId.get(entry.testId);
				if (entrySuites) {
					this.applyBeforeAllTransition(
						state,
						entrySuites,
						entry.hooks,
						entry.testId,
					);
				}
			}
		}

		const executedBeforeAllHooks =
			handoff && handoff.workerStepInspectionAvailable
				? handoff.executedBeforeAllHooks
				: fallbackExecutedBeforeAllHooks(steps);

		const reusedBeforeAllHooks = this.applyBeforeAllTransition(
			state,
			suites,
			executedBeforeAllHooks,
			test.id,
		);

		let workerTestIndex: number;
		if (handoff) {
			workerTestIndex = adoptedPriorUnobserved
				? Math.max(handoff.workerTestIndex, state.testCount)
				: handoff.workerTestIndex;
			state.testCount = workerTestIndex + 1;
		} else {
			workerTestIndex = state.testCount;
			state.testCount += 1;
		}

		let reusedWorkerFixtures: string[];
		if (handoff && handoff.workerStepInspectionAvailable) {
			// When adopting a prior no-handoff test (e.g. `beforeAll` ran then a
			// modifier skipped before `testTraceContext`), merge any worker
			// fixtures that survived that test and weren't touched in this test.
			const inheritedFromUnobserved = adoptedPriorUnobserved
				? state.initializedWorkerFixtures.filter(
						(name) => !stepAnalysis.nonCleanupFixtureNames.has(name),
					)
				: [];
			reusedWorkerFixtures = dedupeStrings([
				...inheritedFromUnobserved,
				...handoff.reusedWorkerFixtures.filter(
					(name) => !stepAnalysis.nonCleanupFixtureNames.has(name),
				),
			]);
			const nextLive = new Set<string>(reusedWorkerFixtures);
			for (const name of stepAnalysis.survivingFixtures) {
				nextLive.add(name);
			}
			state.initializedWorkerFixtures = [...nextLive];
		} else {
			reusedWorkerFixtures = state.initializedWorkerFixtures.filter(
				(name) => !stepAnalysis.nonCleanupFixtureNames.has(name),
			);
			const nextLive = new Set<string>(reusedWorkerFixtures);
			for (const name of stepAnalysis.survivingFixtures) {
				nextLive.add(name);
			}
			state.initializedWorkerFixtures = [...nextLive];
		}

		const startMs = result.startTime?.getTime();
		if (typeof startMs === "number" && !Number.isNaN(startMs)) {
			state.lastTestEndTimeMs = startMs + (result.duration ?? 0);
		}

		const failed =
			result.status !== "skipped" && result.status !== test.expectedStatus;
		if (failed || stepAnalysis.hasWorkerCleanup) {
			if (handoff?.workerId) {
				this.statesByWorkerId.delete(handoff.workerId);
			}
			if (
				hasWorkerIndex &&
				this.statesByWorkerIndex.get(result.workerIndex) === state
			) {
				this.statesByWorkerIndex.delete(result.workerIndex);
			}
		}

		return {
			declaredFixtures: handoff?.declaredFixtures,
			reusedWorkerFixtures: dedupeStrings(reusedWorkerFixtures),
			reusedBeforeAllHooks,
			workerTestIndex,
		};
	}

	private resolveWorkerState(
		handoff: FixtureDependenciesHandoff | undefined,
		result: TestResult,
		hasWorkerIndex: boolean,
	):
		| { state: TrackedWorkerState; adoptedPriorUnobserved: boolean }
		| undefined {
		const startMs = result.startTime?.getTime();
		// Allow a small tolerance for monotonic-vs-wall-clock rounding between
		// consecutive tests on the same worker while still catching overlapping
		// concurrent shards sharing a `workerIndex` in `merge-reports`.
		const CLOCK_SKEW_TOLERANCE_MS = 50;
		const isOverlapping = (candidate: TrackedWorkerState) =>
			typeof startMs === "number" &&
			!Number.isNaN(startMs) &&
			candidate.lastTestEndTimeMs !== undefined &&
			startMs + CLOCK_SKEW_TOLERANCE_MS < candidate.lastTestEndTimeMs;

		if (handoff) {
			let state = this.statesByWorkerId.get(handoff.workerId);
			let adoptedPriorUnobserved = false;
			if (!state) {
				const priorByIndex = hasWorkerIndex
					? this.statesByWorkerIndex.get(result.workerIndex)
					: undefined;
				if (
					priorByIndex &&
					!priorByIndex.hasWorkerId &&
					!isOverlapping(priorByIndex)
				) {
					state = priorByIndex;
					state.hasWorkerId = true;
					adoptedPriorUnobserved = true;
				} else {
					state = createTrackedWorkerState(true);
				}
				this.statesByWorkerId.set(handoff.workerId, state);
			}
			if (hasWorkerIndex) {
				this.statesByWorkerIndex.set(result.workerIndex, state);
			}
			return { state, adoptedPriorUnobserved };
		}

		if (!hasWorkerIndex) {
			return undefined;
		}

		let state = this.statesByWorkerIndex.get(result.workerIndex);
		if (!state || isOverlapping(state)) {
			state = createTrackedWorkerState(false);
			this.statesByWorkerIndex.set(result.workerIndex, state);
		}
		return { state, adoptedPriorUnobserved: false };
	}

	/**
	 * Transitions `state.activeSuites` to `suites`, prunes exited suites,
	 * collects reused `beforeAll` hook titles from still-active ancestors, and
	 * registers `executedHooks` on the newly entered suite that owns each hook.
	 */
	private applyBeforeAllTransition(
		state: TrackedWorkerState,
		suites: Suite[],
		executedHooks: ExecutedBeforeAllHook[],
		testId: string,
	): string[] {
		const sharedDepth = commonSuitePrefixLength(state.activeSuites, suites);
		for (const exitedSuite of state.activeSuites.slice(sharedDepth)) {
			state.activeBeforeAllBySuite.delete(exitedSuite);
		}

		const executedKeys = new Set(executedHooks.map(hookIdentityKey));
		const reusedBeforeAllHooks: string[] = [];
		const seenReusedKeys = new Set<string>();
		for (const activeSuite of suites.slice(0, sharedDepth)) {
			for (const hook of state.activeBeforeAllBySuite.get(activeSuite) ?? []) {
				const key = hookIdentityKey(hook);
				if (!executedKeys.has(key) && !seenReusedKeys.has(key)) {
					seenReusedKeys.add(key);
					reusedBeforeAllHooks.push(hook.title);
				}
			}
		}

		const newlyEnteredSuites = suites.slice(sharedDepth);
		if (executedHooks.length > 0 && newlyEnteredSuites.length > 0) {
			const owners = resolveHookOwnerSuites(executedHooks, newlyEnteredSuites);
			for (let i = 0; i < executedHooks.length; i++) {
				const hook = executedHooks[i];
				const owner = owners[i];
				const key = hookIdentityKey(hook);
				let list = state.activeBeforeAllBySuite.get(owner);
				if (!list) {
					list = [];
					state.activeBeforeAllBySuite.set(owner, list);
				}
				if (!list.some((existing) => hookIdentityKey(existing) === key)) {
					list.push(hook);
				}
			}
		}

		state.activeSuites = suites;
		state.seenTestIds.add(testId);
		return reusedBeforeAllHooks;
	}
}

function createTrackedWorkerState(hasWorkerId: boolean): TrackedWorkerState {
	return {
		testCount: 0,
		initializedWorkerFixtures: [],
		activeSuites: [],
		activeBeforeAllBySuite: new Map(),
		seenTestIds: new Set(),
		hasWorkerId,
		lastTestEndTimeMs: undefined,
	};
}

function getAncestorSuites(test: TestCase): Suite[] {
	const suites: Suite[] = [];
	for (
		let suite: Suite | undefined = test.parent;
		suite;
		suite = suite.parent
	) {
		if (suite.type === "file" || suite.type === "describe") {
			suites.push(suite);
		}
	}
	suites.reverse();
	if (suites.length === 0 && test.parent) {
		return [test.parent];
	}
	return suites;
}

function commonSuitePrefixLength(
	a: readonly Suite[],
	b: readonly Suite[],
): number {
	const limit = Math.min(a.length, b.length);
	let i = 0;
	while (i < limit && a[i] === b[i]) {
		i++;
	}
	return i;
}

/**
 * Resolves the owning `Suite` for each `beforeAll` hook among
 * `newlyEnteredSuites` (ordered outermost -> innermost).
 *
 * 1. For each hook, picks the deepest newly entered suite whose `location`
 *    precedes the hook's `location` in the same file, stepping out of a
 *    candidate `describe` suite when the hook appears strictly after all
 *    descendants of that suite at the same or shallower indentation column
 *    (handling `beforeAll` declared after a nested `describe`).
 * 2. Applies Playwright's outer-to-inner execution order:
 *    - Monotonically clamps earlier hooks to `<=` later hooks' depth.
 *    - If an earlier-executed hook sits at a later line in the same file than
 *      a later-executed hook, it must belong to a strictly outer suite.
 */
function resolveHookOwnerSuites(
	hooks: readonly ExecutedBeforeAllHook[],
	newlyEnteredSuites: readonly Suite[],
): Suite[] {
	const indices = hooks.map((hook) =>
		findOwnerSuiteIndex(hook, newlyEnteredSuites),
	);
	for (let i = indices.length - 2; i >= 0; i--) {
		const earlier = hooks[i];
		const later = hooks[i + 1];
		const earlierAfterLaterInSameFile =
			earlier.location &&
			later.location &&
			normalizeFilePath(earlier.location.file) ===
				normalizeFilePath(later.location.file) &&
			(earlier.location.line > later.location.line ||
				(earlier.location.line === later.location.line &&
					earlier.location.column > later.location.column));

		if (earlierAfterLaterInSameFile) {
			const maxOuterIndex = Math.max(0, indices[i + 1] - 1);
			if (indices[i] > maxOuterIndex) {
				indices[i] = maxOuterIndex;
			}
		} else if (indices[i] > indices[i + 1]) {
			indices[i] = indices[i + 1];
		}
	}
	return indices.map((index) => newlyEnteredSuites[index]);
}

function findOwnerSuiteIndex(
	hook: ExecutedBeforeAllHook,
	newlyEnteredSuites: readonly Suite[],
): number {
	if (newlyEnteredSuites.length === 1 || !hook.location) {
		return newlyEnteredSuites.length - 1;
	}

	const hookFile = normalizeFilePath(hook.location.file);
	const fileSuite = newlyEnteredSuites.find((suite) => suite.type === "file");
	const expectedFile = fileSuite?.location?.file
		? normalizeFilePath(fileSuite.location.file)
		: newlyEnteredSuites.find((suite) => suite.location?.file)?.location?.file;
	const normalizedExpectedFile = expectedFile
		? normalizeFilePath(expectedFile)
		: undefined;

	// If the hook was registered from a helper file outside this spec, attach
	// it conservatively to the deepest newly entered suite to avoid false positives.
	if (normalizedExpectedFile && hookFile !== normalizedExpectedFile) {
		return newlyEnteredSuites.length - 1;
	}

	for (let i = newlyEnteredSuites.length - 1; i >= 0; i--) {
		const suite = newlyEnteredSuites[i];
		if (suite.type === "file") {
			return i;
		}
		if (suite.location) {
			const suiteFile = normalizeFilePath(suite.location.file);
			if (
				suiteFile === hookFile &&
				(suite.location.line < hook.location.line ||
					(suite.location.line === hook.location.line &&
						suite.location.column <= hook.location.column))
			) {
				// If the hook sits strictly after every descendant of this
				// describe block and is not indented inside it, it belongs to
				// an outer suite (declared after the nested describe closed).
				const maxLine = maxDescendantLineInFile(suite, hookFile);
				if (
					maxLine !== undefined &&
					hook.location.line > maxLine &&
					hook.location.column <= suite.location.column
				) {
					continue;
				}
				return i;
			}
		}
	}

	return 0;
}

function maxDescendantLineInFile(
	suite: Suite,
	normalizedFile: string,
): number | undefined {
	let maxLine: number | undefined;
	const consider = (loc?: { file: string; line: number }) => {
		if (!loc || normalizeFilePath(loc.file) !== normalizedFile) {
			return;
		}
		if (maxLine === undefined || loc.line > maxLine) {
			maxLine = loc.line;
		}
	};
	for (const test of suite.allTests?.() ?? []) {
		consider(test.location);
	}
	const walkSuites = (current: Suite) => {
		for (const child of current.suites ?? []) {
			consider(child.location);
			walkSuites(child);
		}
	};
	walkSuites(suite);
	return maxLine;
}

function fallbackExecutedBeforeAllHooks(
	steps: readonly TestStep[],
): ExecutedBeforeAllHook[] {
	const beforeHooks = steps.find(
		(step) => step.category === "hook" && step.title === "Before Hooks",
	);
	if (!beforeHooks) {
		return [];
	}

	const hooks: ExecutedBeforeAllHook[] = [];
	for (const step of beforeHooks.steps ?? []) {
		if (
			step.category === "hook" &&
			step.title === "beforeAll hook" &&
			!step.error
		) {
			hooks.push(
				step.location
					? {
							title: step.title,
							location: {
								file: step.location.file,
								line: step.location.line,
								column: step.location.column,
							},
						}
					: { title: step.title },
			);
		}
	}
	return hooks;
}

function unseenHistorySuffix(
	history: readonly FileBeforeAllHistoryEntry[],
	seenTestIds: ReadonlySet<string>,
): FileBeforeAllHistoryEntry[] {
	let lastSeenIndex = -1;
	for (let i = history.length - 1; i >= 0; i--) {
		if (seenTestIds.has(history[i].testId)) {
			lastSeenIndex = i;
			break;
		}
	}
	return history.slice(lastSeenIndex + 1);
}

function toReporterStepNodes(steps: readonly TestStep[]): FixtureStepNode[] {
	return steps.map((step) => ({
		title: step.title,
		category: step.category,
		hasError: step.error !== undefined,
		location: step.location
			? {
					file: step.location.file,
					line: step.location.line,
					column: step.location.column,
				}
			: undefined,
		steps: step.steps?.length ? toReporterStepNodes(step.steps) : undefined,
	}));
}
