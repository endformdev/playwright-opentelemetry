import type { TestInfo } from "@playwright/test";
import type { ResolvedPlaywrightOpentelemetryConfig } from "../shared/config";
import { filterRetainedDestinations } from "../shared/destinations";
import {
	commonPrefixLength,
	dedupeStrings,
	extractFixtureNameFromStepTitle,
	extractFixtureParameterNames,
	FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
	type FixtureDependenciesHandoff,
	isInternalFixtureFile,
	isInternalFixtureName,
	isModifierHookTitle,
	isSuitePathPrefix,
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
	type FixtureStepObservation,
	getWorkerTraceState,
	type PendingWorkerTestObservation,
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
	"file" | "fn" | "titlePath"
> & {
	expectedStatus?: TestInfo["expectedStatus"];
	status?: TestInfo["status"];
};

export interface FixtureDependencySession {
	declaredFixtures: string[] | undefined;
	reusedWorkerFixtures: string[];
	reusedBeforeAllHooks: string[];
	beforeAllStepsThisTest: Set<InternalStepLike>;
	beforeAllTitlesThisTest: string[];
	suitePath: string[];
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
 * Finalizes the previous test's worker-scoped fixture detections, computes
 * which worker preconditions were reused for this test, and parses the test's
 * declared fixture dependencies from `testInfo.fn`.
 */
export function beginFixtureDependencyTracking(
	testInfo: FixtureDependencyTestInfo,
): FixtureDependencySession {
	const preconditions = getWorkerTraceState().workerPreconditions;
	finalizePendingPreviousTest(preconditions);

	const suitePath = suitePathFor(testInfo);
	pruneExitedBeforeAllHooks(preconditions, suitePath);

	const workerTestIndex = preconditions.testCount;
	preconditions.testCount += 1;

	const rawDeclared = extractFixtureParameterNames(testInfo.fn);
	const declaredFixtures = rawDeclared
		? rawDeclared.filter((name) => !isInternalFixtureName(name))
		: undefined;

	const allSteps = readInternalSteps(testInfo);
	const workerStepInspectionAvailable = allSteps !== undefined;

	const beforeAllStepsThisTest = new Set<InternalStepLike>();
	const beforeAllTitlesThisTest: string[] = [];

	if (allSteps) {
		const beforeHooks = findTopLevelHookStep(allSteps, "Before Hooks");
		if (beforeHooks) {
			for (const child of readChildSteps(beforeHooks)) {
				// At this point, `beforeAll` hooks for this test have finished
				// (`endWallTime !== undefined`), whereas any enclosing
				// `beforeEach` hook is still open (`endWallTime === undefined`).
				if (
					child.category === "hook" &&
					child.endWallTime !== undefined &&
					!isModifierHookTitle(child.title)
				) {
					beforeAllStepsThisTest.add(child);
					if (child.error === undefined && child.title) {
						beforeAllTitlesThisTest.push(child.title);
					}
				}
			}
		}
	}

	const currentBeforeAllSet = new Set(beforeAllTitlesThisTest);
	const reusedBeforeAllHooks = dedupeStrings(
		preconditions.activeBeforeAllHooks
			.filter(
				(hook) =>
					isSuitePathPrefix(hook.suitePath, suitePath) &&
					!currentBeforeAllSet.has(hook.title),
			)
			.map((hook) => hook.title),
	);

	return {
		declaredFixtures,
		reusedWorkerFixtures: [...preconditions.initializedWorkerFixtures],
		reusedBeforeAllHooks,
		beforeAllStepsThisTest,
		beforeAllTitlesThisTest: dedupeStrings(beforeAllTitlesThisTest),
		suitePath,
		workerTestIndex,
		workerStepInspectionAvailable,
	};
}

/**
 * Called during `testTraceContext` teardown (after `Before Hooks`, the test
 * body, `afterEach`, and user test-scoped fixture teardowns have run).
 *
 * Records this test's `Before Hooks` fixtures so the next test in this worker
 * can confirm which ones stayed alive across `After Hooks`, and returns the
 * handoff payload for this test.
 */
export function finishFixtureDependencyTracking(
	session: FixtureDependencySession,
	testInfo: FixtureDependencyTestInfo,
): FixtureDependenciesHandoff {
	const preconditions = getWorkerTraceState().workerPreconditions;
	const allSteps = readInternalSteps(testInfo);
	const workerStepInspectionAvailable =
		session.workerStepInspectionAvailable && allSteps !== undefined;

	let reusedWorkerFixtures = session.reusedWorkerFixtures;

	if (allSteps) {
		const beforeHooks = findTopLevelHookStep(allSteps, "Before Hooks");
		const beforeFixtures = beforeHooks
			? collectBeforeHooksFixtures(beforeHooks, session.beforeAllStepsThisTest)
			: [];

		// A fixture that actually ran setup in this test's `Before Hooks` was
		// not reused from an earlier test in this worker.
		const setupInThisTest = new Set(beforeFixtures.map((entry) => entry.name));
		if (setupInThisTest.size > 0) {
			reusedWorkerFixtures = reusedWorkerFixtures.filter(
				(name) => !setupInThisTest.has(name),
			);
			preconditions.initializedWorkerFixtures =
				preconditions.initializedWorkerFixtures.filter(
					(name) => !setupInThisTest.has(name),
				);
		}

		const failed =
			testInfo.status !== undefined &&
			testInfo.expectedStatus !== undefined &&
			testInfo.status !== "skipped" &&
			testInfo.status !== testInfo.expectedStatus;

		preconditions.pendingPreviousTest = {
			beforeFixtures,
			allSteps,
			failed,
		};
	} else {
		preconditions.pendingPreviousTest = undefined;
	}

	for (const title of session.beforeAllTitlesThisTest) {
		const alreadyTracked = preconditions.activeBeforeAllHooks.some(
			(hook) =>
				hook.title === title &&
				hook.suitePath.length === session.suitePath.length &&
				isSuitePathPrefix(hook.suitePath, session.suitePath),
		);
		if (!alreadyTracked) {
			preconditions.activeBeforeAllHooks.push({
				title,
				suitePath: session.suitePath,
			});
		}
	}
	preconditions.previousSuitePath = session.suitePath;

	return {
		declaredFixtures: session.declaredFixtures,
		reusedWorkerFixtures: dedupeStrings(reusedWorkerFixtures),
		reusedBeforeAllHooks: dedupeStrings(session.reusedBeforeAllHooks),
		workerTestIndex: session.workerTestIndex,
		workerStepInspectionAvailable,
	};
}

/**
 * Hands the test's fixture dependency and worker reuse metadata to the
 * reporter, when anything retains this test. Never rejects.
 */
export async function handOffFixtureDependencies(
	handoff: FixtureDependenciesHandoff,
	config: ResolvedPlaywrightOpentelemetryConfig,
	options: HandOffFixtureDependenciesOptions,
): Promise<void> {
	try {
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

		const body = JSON.stringify(handoff);
		if (config.attachFixtureData) {
			await options.testInfo.attach(FIXTURE_DEPENDENCIES_ATTACHMENT_NAME, {
				body,
				contentType: "application/json",
			});
			return;
		}
		await writeFixtureHandoffFile(
			options.testInfo,
			FIXTURE_DEPENDENCIES_HANDOFF_FILE,
			body,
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
		const workerCleanup = findTopLevelHookStep(
			pending.allSteps,
			"Worker Cleanup",
		);
		if (pending.failed || workerCleanup) {
			preconditions.initializedWorkerFixtures = [];
			preconditions.activeBeforeAllHooks = [];
			preconditions.previousSuitePath = undefined;
			return;
		}

		const afterHooks = findTopLevelHookStep(pending.allSteps, "After Hooks");
		const afterCounts = afterHooks
			? countFixtureSteps(afterHooks, { includeFailed: true })
			: new Map<string, number>();

		for (const fixture of pending.beforeFixtures) {
			const key = fixtureCountKey(fixture.name, fixture.locationKey);
			const tornDownCount = afterCounts.get(key) ?? 0;
			if (fixture.count > tornDownCount) {
				if (!preconditions.initializedWorkerFixtures.includes(fixture.name)) {
					preconditions.initializedWorkerFixtures.push(fixture.name);
				}
			}
		}
	} catch {
		// Degrade gracefully if Playwright's internal step structure changes.
	}
}

function pruneExitedBeforeAllHooks(
	preconditions: WorkerPreconditionState,
	currentSuitePath: string[],
): void {
	if (!preconditions.previousSuitePath) {
		return;
	}
	const sharedDepth = commonPrefixLength(
		preconditions.previousSuitePath,
		currentSuitePath,
	);
	preconditions.activeBeforeAllHooks =
		preconditions.activeBeforeAllHooks.filter(
			(hook) =>
				hook.suitePath.length <= sharedDepth &&
				isSuitePathPrefix(hook.suitePath, currentSuitePath),
		);
}

/**
 * Collects non-internal fixture setups in `Before Hooks`, accounting for
 * Playwright tearing down test-scoped fixtures inside `beforeAll` hooks.
 */
function collectBeforeHooksFixtures(
	beforeHooks: InternalStepLike,
	beforeAllSteps: Set<InternalStepLike>,
): FixtureStepObservation[] {
	const counts = new Map<string, FixtureStepObservation>();

	const addObservation = (name: string, locationKey: string, delta: number) => {
		if (delta <= 0) {
			return;
		}
		const key = fixtureCountKey(name, locationKey);
		const existing = counts.get(key);
		if (existing) {
			existing.count += delta;
		} else {
			counts.set(key, { name, locationKey, count: delta });
		}
	};

	const walkNonBeforeAll = (step: InternalStepLike) => {
		for (const child of readChildSteps(step)) {
			if (beforeAllSteps.has(child)) {
				continue;
			}
			const extracted = extractVisibleFixtureStep(child, {
				includeFailed: false,
			});
			if (extracted) {
				addObservation(extracted.name, extracted.locationKey, 1);
			}
			walkNonBeforeAll(child);
		}
	};

	// Inside `beforeAll`, Playwright sets up fixtures and tears down any
	// test-scoped fixtures in `finally` using the same `(name, location)`.
	// An odd count for a given `(name, location)` means it survived teardown
	// and is worker-scoped.
	for (const beforeAllStep of beforeAllSteps) {
		const occurrences = countFixtureSteps(beforeAllStep, {
			includeFailed: false,
		});
		for (const [key, count] of occurrences) {
			if (count % 2 === 1) {
				const { name, locationKey } = parseFixtureCountKey(key);
				addObservation(name, locationKey, 1);
			}
		}
	}

	walkNonBeforeAll(beforeHooks);
	return [...counts.values()];
}

function countFixtureSteps(
	root: InternalStepLike,
	options: { includeFailed: boolean },
): Map<string, number> {
	const counts = new Map<string, number>();
	const walk = (step: InternalStepLike) => {
		for (const child of readChildSteps(step)) {
			const extracted = extractVisibleFixtureStep(child, options);
			if (extracted) {
				const key = fixtureCountKey(extracted.name, extracted.locationKey);
				counts.set(key, (counts.get(key) ?? 0) + 1);
			}
			walk(child);
		}
	};
	walk(root);
	return counts;
}

function extractVisibleFixtureStep(
	step: InternalStepLike,
	options: { includeFailed: boolean },
): { name: string; locationKey: string } | undefined {
	if (step.category !== "fixture") {
		return undefined;
	}
	// Skip Playwright's own internal boxed fixtures (e.g. `playwright`,
	// `_browserOptions`, `_reuseContext`), while keeping user `{ box: true }`
	// fixtures (`group === "configuration"`) and regular fixtures (`undefined`).
	if (step.group === "internal") {
		return undefined;
	}
	if (!options.includeFailed && step.error !== undefined) {
		return undefined;
	}
	const frame = step.stack?.[0];
	if (frame?.file && isInternalFixtureFile(frame.file)) {
		return undefined;
	}
	const name = extractFixtureNameFromStepTitle(step.title);
	if (!name || isInternalFixtureName(name)) {
		return undefined;
	}
	const locationKey = frame?.file
		? `${frame.file}:${frame.line ?? 0}:${frame.column ?? 0}`
		: "";
	return { name, locationKey };
}

function suitePathFor(testInfo: FixtureDependencyTestInfo): string[] {
	// In Playwright workers, `testInfo.titlePath` is `[specFile, ...describes, testTitle]`.
	const describes =
		Array.isArray(testInfo.titlePath) && testInfo.titlePath.length > 2
			? testInfo.titlePath.slice(1, -1)
			: [];
	return [testInfo.file ?? "", ...describes];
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

function fixtureCountKey(name: string, locationKey: string): string {
	return `${name}\0${locationKey}`;
}

function parseFixtureCountKey(key: string): {
	name: string;
	locationKey: string;
} {
	const sep = key.indexOf("\0");
	return {
		name: sep === -1 ? key : key.slice(0, sep),
		locationKey: sep === -1 ? "" : key.slice(sep + 1),
	};
}

// Re-export type only for internal tests/consumers if needed.
export type { PendingWorkerTestObservation };
