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
 * - Attributes `beforeAll` hooks to real Playwright `Suite` objects (by object
 *   identity, not title path) using each suite's `location`, handling
 *   file-level hooks across sibling describes, nested describes, anonymous
 *   describes, same-titled describes, and multiple hooks with the same title.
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
		const stepAnalysis = analyzeFixtureSteps(toReporterStepNodes(steps));

		const hasWorkerIndex =
			typeof result.workerIndex === "number" && result.workerIndex >= 0;

		const state = this.resolveWorkerState(handoff, result, hasWorkerIndex);
		if (!state) {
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
			workerTestIndex = handoff.workerTestIndex;
			state.testCount = handoff.workerTestIndex + 1;
		} else {
			workerTestIndex = state.testCount;
			state.testCount += 1;
		}

		let reusedWorkerFixtures: string[];
		if (handoff && handoff.workerStepInspectionAvailable) {
			reusedWorkerFixtures = handoff.reusedWorkerFixtures;
			// Keep reporter state synced so a later test without a handoff
			// (e.g. throwing `beforeAll`) sees the right live worker fixtures.
			const nextLive = new Set<string>(handoff.reusedWorkerFixtures);
			for (const name of stepAnalysis.survivingFixtures) {
				nextLive.add(name);
			}
			state.initializedWorkerFixtures = [...nextLive];
		} else {
			reusedWorkerFixtures = state.initializedWorkerFixtures.filter(
				(name) => !stepAnalysis.setupFixtureNames.has(name),
			);
			const nextLive = new Set<string>(reusedWorkerFixtures);
			for (const name of stepAnalysis.survivingFixtures) {
				nextLive.add(name);
			}
			state.initializedWorkerFixtures = [...nextLive];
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
	): TrackedWorkerState | undefined {
		if (handoff) {
			let state = this.statesByWorkerId.get(handoff.workerId);
			if (!state) {
				state = createTrackedWorkerState();
				this.statesByWorkerId.set(handoff.workerId, state);
			}
			if (hasWorkerIndex) {
				this.statesByWorkerIndex.set(result.workerIndex, state);
			}
			return state;
		}

		if (!hasWorkerIndex) {
			return undefined;
		}

		let state = this.statesByWorkerIndex.get(result.workerIndex);
		if (!state) {
			state = createTrackedWorkerState();
			this.statesByWorkerIndex.set(result.workerIndex, state);
		}
		return state;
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

function createTrackedWorkerState(): TrackedWorkerState {
	return {
		testCount: 0,
		initializedWorkerFixtures: [],
		activeSuites: [],
		activeBeforeAllBySuite: new Map(),
		seenTestIds: new Set(),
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
 * Uses each suite's `location`: the owner is the deepest newly entered suite
 * whose `location` precedes the hook's `location` in the same file (or the file
 * suite when the hook precedes all newly entered describes). Because Playwright
 * executes `beforeAll` hooks from outermost to innermost suite, resolved owner
 * depths are also clamped monotonically backwards.
 */
function resolveHookOwnerSuites(
	hooks: readonly ExecutedBeforeAllHook[],
	newlyEnteredSuites: readonly Suite[],
): Suite[] {
	const indices = hooks.map((hook) =>
		findOwnerSuiteIndex(hook, newlyEnteredSuites),
	);
	// Playwright runs outer suites' beforeAll hooks before inner suites'.
	for (let i = indices.length - 2; i >= 0; i--) {
		if (indices[i] > indices[i + 1]) {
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
				return i;
			}
		}
	}

	return 0;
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
