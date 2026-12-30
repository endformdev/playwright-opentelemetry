import type { TestInfo } from "@playwright/test";
import type { ResolvedPlaywrightOpentelemetryConfig } from "../shared/config";
import { filterRetainedDestinations } from "../shared/destinations";
import {
	analyzeFixtureSteps,
	dedupeStrings,
	type ExecutedBeforeAllHook,
	extractFixtureParameterNames,
	type FileBeforeAllHistoryEntry,
	FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
	type FixtureDependenciesHandoff,
	type FixtureStepNode,
	type HookLocation,
	isInternalFixtureName,
	isModifierHookTitle,
} from "../shared/fixture-dependencies";
import {
	FIXTURE_DEPENDENCIES_HANDOFF_FILE,
	type FixtureHandoffTestInfo,
	writeFixtureHandoffFile,
} from "../shared/fixture-handoff";
import {
	type PlaywrightTraceOption,
	shouldRetainPlaywrightTrace,
} from "../shared/playwright-trace";
import {
	getWorkerTraceState,
	type WorkerPreconditionState,
} from "./worker-trace-state";

interface InternalStepLike {
	title: string;
	category: string;
	group?: string;
	endWallTime?: number;
	error?: unknown;
	stack?: ReadonlyArray<{ file?: string; line?: number; column?: number }>;
	steps?: readonly unknown[];
}

export type FixtureDependencyTestInfo = Pick<
	TestInfo,
	"file" | "fn" | "testId" | "retry"
>;

export interface FixtureDependencySession {
	workerId: string;
	testId: string;
	declaredFixtures: string[] | undefined;
	reusedWorkerFixtures: string[];
	executedBeforeAllHooks: ExecutedBeforeAllHook[];
	priorFileBeforeAllHistory: FileBeforeAllHistoryEntry[];
	workerTestIndex: number;
	workerStepInspectionAvailable: boolean;
}

type HandOffFixtureDependenciesOptions = {
	trace: PlaywrightTraceOption | undefined;
	testInfo: FixtureHandoffTestInfo &
		Pick<TestInfo, "attach" | "expectedStatus" | "status">;
};

/**
 * Called at the start of `testTraceContext` (inside `Before Hooks`, after all
 * `beforeAll` hooks for this test have already completed and before any
 * `beforeEach` hook or user test fixture finishes).
 *
 * Returns `undefined` when invoked inside a `beforeAll`/`afterAll` hook (e.g.
 * if a user's `beforeAll` explicitly requests `testTraceContext`) or on any
 * unexpected error so it can never break a test.
 */
export function beginFixtureDependencyTracking(
	testInfo: FixtureDependencyTestInfo,
): FixtureDependencySession | undefined {
	try {
		if (isRunningInsideAllHook(testInfo)) {
			return undefined;
		}

		const preconditions = getWorkerTraceState().workerPreconditions;
		const attemptKey = `${testInfo.testId}:${testInfo.retry}`;
		if (preconditions.lastTrackedAttemptKey === attemptKey) {
			return undefined;
		}
		preconditions.lastTrackedAttemptKey = attemptKey;

		finalizePendingPreviousTest(preconditions);

		if (preconditions.currentFile !== testInfo.file) {
			preconditions.currentFile = testInfo.file;
			preconditions.fileBeforeAllHistory = [];
		}

		const workerTestIndex = preconditions.testCount;
		preconditions.testCount += 1;

		const rawDeclared = extractFixtureParameterNames(testInfo.fn);
		const declaredFixtures = rawDeclared
			? rawDeclared.filter((name) => !isInternalFixtureName(name))
			: undefined;

		const allSteps = readInternalSteps(testInfo);
		const workerStepInspectionAvailable = allSteps !== undefined;
		const executedBeforeAllHooks = allSteps
			? collectCompletedBeforeAllHooks(allSteps)
			: [];

		const priorFileBeforeAllHistory = preconditions.fileBeforeAllHistory.map(
			(entry) => ({
				testId: entry.testId,
				hooks: [...entry.hooks],
			}),
		);

		return {
			workerId: preconditions.workerId,
			testId: testInfo.testId,
			declaredFixtures,
			reusedWorkerFixtures: [...preconditions.initializedWorkerFixtures],
			executedBeforeAllHooks,
			priorFileBeforeAllHistory,
			workerTestIndex,
			workerStepInspectionAvailable,
		};
	} catch {
		return undefined;
	}
}

/**
 * Called during `testTraceContext` teardown (in `finally` after `use()`
 * resolves). Records this test's step tree so the next test in this worker can
 * confirm which fixtures stayed alive across `After Hooks`, and returns the
 * handoff payload for this test. Never throws.
 */
export function finishFixtureDependencyTracking(
	session: FixtureDependencySession,
	testInfo: FixtureDependencyTestInfo,
): FixtureDependenciesHandoff {
	try {
		const preconditions = getWorkerTraceState().workerPreconditions;
		const allSteps = readInternalSteps(testInfo);
		const workerStepInspectionAvailable =
			session.workerStepInspectionAvailable && allSteps !== undefined;

		let reusedWorkerFixtures = session.reusedWorkerFixtures;

		if (allSteps) {
			const analysis = analyzeFixtureSteps(toFixtureStepNodes(allSteps));
			// Any fixture that ran setup in this test was not reused from an
			// earlier test in this worker.
			if (analysis.setupFixtureNames.size > 0) {
				reusedWorkerFixtures = reusedWorkerFixtures.filter(
					(name) => !analysis.setupFixtureNames.has(name),
				);
				preconditions.initializedWorkerFixtures =
					preconditions.initializedWorkerFixtures.filter(
						(name) => !analysis.setupFixtureNames.has(name),
					);
			}
			preconditions.pendingPreviousTest = { allSteps };
		} else {
			preconditions.pendingPreviousTest = undefined;
		}

		// Record every test in the file once any `beforeAll` hook has executed
		// so suite exits between non-retained tests can be reconstructed.
		if (
			session.executedBeforeAllHooks.length > 0 ||
			preconditions.fileBeforeAllHistory.length > 0
		) {
			preconditions.fileBeforeAllHistory.push({
				testId: session.testId,
				hooks: session.executedBeforeAllHooks,
			});
		}

		return {
			workerId: session.workerId,
			declaredFixtures: session.declaredFixtures,
			reusedWorkerFixtures: dedupeStrings(reusedWorkerFixtures),
			executedBeforeAllHooks: session.executedBeforeAllHooks,
			...(session.priorFileBeforeAllHistory.length > 0 && {
				priorFileBeforeAllHistory: session.priorFileBeforeAllHistory,
			}),
			workerTestIndex: session.workerTestIndex,
			workerStepInspectionAvailable,
		};
	} catch {
		return {
			workerId: session.workerId,
			declaredFixtures: session.declaredFixtures,
			reusedWorkerFixtures: dedupeStrings(session.reusedWorkerFixtures),
			executedBeforeAllHooks: session.executedBeforeAllHooks,
			workerTestIndex: session.workerTestIndex,
			workerStepInspectionAvailable: false,
		};
	}
}

/**
 * Hands the test's fixture dependency and worker precondition metadata to the
 * reporter. Never rejects.
 *
 * - In file handoff mode (`!attachFixtureData`), always writes the small JSON
 *   file so the reporter can keep worker/suite state in sync even for
 *   non-retained tests (the reporter deletes the handoff directory in
 *   `onTestEnd` regardless of retention).
 * - In `attachFixtureData` mode (`merge-reports`), attaches only for retained
 *   tests so Playwright's own reports are not cluttered with attachments on
 *   discarded tests; `priorFileBeforeAllHistory` allows reconstructing earlier
 *   `beforeAll` hooks from non-retained tests.
 */
export async function handOffFixtureDependencies(
	handoff: FixtureDependenciesHandoff,
	config: ResolvedPlaywrightOpentelemetryConfig,
	options: HandOffFixtureDependenciesOptions,
): Promise<void> {
	try {
		if (config.attachFixtureData) {
			const retainsTrace = (trace: PlaywrightTraceOption | null) =>
				shouldRetainPlaywrightTrace(trace ?? options.trace, options.testInfo);
			const retained =
				(config.storeTraceZip && retainsTrace(config.trace)) ||
				[config.otlpDestinations, config.playwrightTraceApiDestinations].some(
					(destinations) =>
						filterRetainedDestinations(destinations, config.trace, retainsTrace)
							.length > 0,
				);
			if (!retained) {
				return;
			}
			await options.testInfo.attach(FIXTURE_DEPENDENCIES_ATTACHMENT_NAME, {
				body: JSON.stringify(handoff),
				contentType: "application/json",
			});
			return;
		}

		await writeFixtureHandoffFile(
			options.testInfo,
			FIXTURE_DEPENDENCIES_HANDOFF_FILE,
			JSON.stringify(handoff),
		);
	} catch (error) {
		console.warn(
			`Failed to store fixture dependencies: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function finalizePendingPreviousTest(
	preconditions: WorkerPreconditionState,
): void {
	const pending = preconditions.pendingPreviousTest;
	// Always clear immediately so references to previous test steps are never retained.
	preconditions.pendingPreviousTest = undefined;
	if (!pending) {
		return;
	}

	try {
		const analysis = analyzeFixtureSteps(toFixtureStepNodes(pending.allSteps));
		if (analysis.hasWorkerCleanup) {
			preconditions.initializedWorkerFixtures = [];
			preconditions.fileBeforeAllHistory = [];
			return;
		}

		for (const name of analysis.survivingFixtures) {
			if (!preconditions.initializedWorkerFixtures.includes(name)) {
				preconditions.initializedWorkerFixtures.push(name);
			}
		}
	} catch {
		// Degrade gracefully if Playwright's internal step structure changes.
	}
}

function collectCompletedBeforeAllHooks(
	allSteps: readonly unknown[],
): ExecutedBeforeAllHook[] {
	const beforeHooks = findTopLevelHookStep(allSteps, "Before Hooks");
	if (!beforeHooks) {
		return [];
	}

	const hooks: ExecutedBeforeAllHook[] = [];
	for (const child of readChildSteps(beforeHooks)) {
		// At `beginFixtureDependencyTracking` time, all `beforeAll` hooks for
		// this test have already completed (`endWallTime !== undefined`),
		// whereas any enclosing `beforeEach` hook is still open.
		if (
			child.category === "hook" &&
			child.endWallTime !== undefined &&
			child.error === undefined &&
			child.title &&
			!isModifierHookTitle(child.title)
		) {
			const location = extractHookLocation(child);
			hooks.push(
				location ? { title: child.title, location } : { title: child.title },
			);
		}
	}
	return hooks;
}

function extractHookLocation(step: InternalStepLike): HookLocation | undefined {
	const frame = step.stack?.[0];
	if (
		frame &&
		typeof frame.file === "string" &&
		typeof frame.line === "number" &&
		typeof frame.column === "number"
	) {
		return { file: frame.file, line: frame.line, column: frame.column };
	}
	return undefined;
}

function toFixtureStepNodes(steps: readonly unknown[]): FixtureStepNode[] {
	const nodes: FixtureStepNode[] = [];
	for (const step of steps) {
		if (!isInternalStepLike(step)) {
			continue;
		}
		const frame = step.stack?.[0];
		nodes.push({
			title: step.title,
			category: step.category,
			group: step.group,
			location: frame
				? { file: frame.file, line: frame.line, column: frame.column }
				: undefined,
			steps: Array.isArray(step.steps)
				? toFixtureStepNodes(step.steps)
				: undefined,
		});
	}
	return nodes;
}

function isRunningInsideAllHook(testInfo: unknown): boolean {
	try {
		const hookType = (
			testInfo as { _currentHookType?: () => unknown } | null | undefined
		)?._currentHookType?.();
		return hookType === "beforeAll" || hookType === "afterAll";
	} catch {
		return false;
	}
}

function readInternalSteps(testInfo: unknown): readonly unknown[] | undefined {
	try {
		if (!testInfo || typeof testInfo !== "object") {
			return undefined;
		}
		const steps = (testInfo as { _steps?: unknown })._steps;
		return Array.isArray(steps) ? steps : undefined;
	} catch {
		return undefined;
	}
}

function findTopLevelHookStep(
	steps: readonly unknown[],
	title: string,
): InternalStepLike | undefined {
	for (const candidate of steps) {
		if (
			isInternalStepLike(candidate) &&
			candidate.category === "hook" &&
			candidate.title === title
		) {
			return candidate;
		}
	}
	return undefined;
}

function readChildSteps(step: InternalStepLike): InternalStepLike[] {
	if (!Array.isArray(step.steps)) {
		return [];
	}
	return step.steps.filter(isInternalStepLike);
}

function isInternalStepLike(value: unknown): value is InternalStepLike {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { title?: unknown }).title === "string" &&
		typeof (value as { category?: unknown }).category === "string"
	);
}
