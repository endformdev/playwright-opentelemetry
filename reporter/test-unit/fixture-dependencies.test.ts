import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Suite, TestCase } from "@playwright/test/reporter";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	beginFixtureDependencyTracking,
	finishFixtureDependencyTracking,
	handOffFixtureDependencies,
} from "../src/fixture/fixture-dependencies";
import { resetWorkerPreconditionState } from "../src/fixture/worker-trace-state";
import {
	ATTR_TEST_FIXTURES,
	ATTR_WORKER_REUSED_BEFORE_ALL,
	ATTR_WORKER_REUSED_FIXTURES,
	ATTR_WORKER_TEST_INDEX,
	TEST_SPAN_NAME,
} from "../src/reporter/reporter-attributes";
import { resolvePlaywrightOpentelemetryConfig } from "../src/shared/config";
import {
	analyzeFixtureSteps,
	extractFixtureNameFromStepTitle,
	extractFixtureParameterNames,
	FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
	type FixtureDependenciesHandoff,
	INTERNAL_FIXTURE_NAMES,
	isInternalFixtureFile,
	isInternalFixtureName,
	parseFixtureDependenciesHandoff,
} from "../src/shared/fixture-dependencies";
import {
	FIXTURE_DEPENDENCIES_HANDOFF_FILE,
	fixtureHandoffDir,
	fixtureHandoffRoot,
} from "../src/shared/fixture-handoff";
import {
	buildConfig,
	buildTestCase,
	buildTestResult,
	PlaywrightOpentelemetryReporter,
	retainedTraceAttachment,
	runReporterTest,
	temporaryOutputDir,
} from "./reporter-harness";

vi.mock("../src/reporter/sender", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/reporter/sender")>()),
	sendSpans: vi.fn(),
}));

import { sendSpans } from "../src/reporter/sender";

/** Helper to construct realistic `Suite` hierarchies with distinct object identities & locations. */
function makeSuite(
	type: "file" | "describe",
	title: string,
	options: {
		parent?: Suite;
		location?: { file: string; line: number; column?: number };
		outputDir?: string;
		otelConfig?: Record<string, unknown>;
	} = {},
): Suite {
	const project = options.outputDir
		? {
				outputDir: options.outputDir,
				use: {
					playwrightOpentelemetry: options.otelConfig ?? {
						otlpEndpoint: { url: "http://localhost:4317/v1/traces" },
						debug: false,
					},
				},
			}
		: undefined;
	const suites: Suite[] = [];
	const tests: TestCase[] = [];
	const suite: Suite = {
		type,
		title,
		parent: options.parent,
		location: options.location
			? {
					file: options.location.file,
					line: options.location.line,
					column: options.location.column ?? 1,
				}
			: undefined,
		project: () => project ?? options.parent?.project(),
		titlePath: () => [
			...(options.parent ? options.parent.titlePath() : ["", "chromium"]),
			...(title ? [title] : []),
		],
		suites,
		tests,
		allTests: () => [...tests, ...suites.flatMap((child) => child.allTests())],
		entries: () => [...suites, ...tests],
	} as unknown as Suite;
	if (options.parent) {
		options.parent.suites.push(suite);
	}
	return suite;
}

function makeTestInSuite(
	id: string,
	title: string,
	parentSuite: Suite,
	line: number,
	expectedStatus: TestCase["expectedStatus"] = "passed",
): TestCase {
	const file = parentSuite.location?.file ?? "/tests/a.spec.ts";
	const testCase = {
		id,
		title,
		parent: parentSuite,
		expectedStatus,
		location: { file, line, column: 1 },
		titlePath: () => [...parentSuite.titlePath(), title],
	} as unknown as TestCase;
	parentSuite.tests.push(testCase);
	return testCase;
}

describe("extractFixtureParameterNames", () => {
	it("extracts fixture names from async and sync arrow and function declarations", () => {
		expect(
			extractFixtureParameterNames(
				async ({ page, ownerPage, seededTeam }: Record<string, unknown>) => {
					void page;
					void ownerPage;
					void seededTeam;
				},
			),
		).toEqual(["page", "ownerPage", "seededTeam"]);

		expect(
			extractFixtureParameterNames(
				({ request }: Record<string, unknown>, _testInfo: unknown) => {
					void request;
				},
			),
		).toEqual(["request"]);

		expect(
			extractFixtureParameterNames(async function namedTest({
				seededOrg,
				myOption,
			}: Record<string, unknown>) {
				void seededOrg;
				void myOption;
			}),
		).toEqual(["seededOrg", "myOption"]);
	});

	it("returns [] for zero-parameter, empty destructuring, and bound/native functions (matching Playwright)", () => {
		expect(extractFixtureParameterNames(async () => {})).toEqual([]);
		// oxlint-disable-next-line no-empty-pattern -- Testing Playwright's empty fixture destructuring pattern
		expect(extractFixtureParameterNames(async ({}) => {})).toEqual([]);
		expect(extractFixtureParameterNames(function () {})).toEqual([]);
		const bound = (async ({ page }: Record<string, unknown>) => {
			void page;
		}).bind(null);
		expect(extractFixtureParameterNames(bound)).toEqual([]);
		expect(extractFixtureParameterNames(Math.max)).toEqual([]);
	});

	it("honors custom fn.toString overrides just like Playwright", () => {
		const wrapped = Object.assign(() => {}, {
			toString: () => "async ({ ownerPage, seededOrg }) => {}",
		});
		expect(extractFixtureParameterNames(wrapped)).toEqual([
			"ownerPage",
			"seededOrg",
		]);
	});

	it("handles aliases, nested destructuring, defaults, strings, escapes, templates, and comments", () => {
		const fn = new Function(
			"return /* lead */ async /* mid */ ({ " +
				"/* c1 */ ownerPage: myPage, " +
				"// line comment\n" +
				'myOption = "a, b): c", ' +
				"computedDefault = Math.max(1, 2), " +
				"nested: { id, role = 'admin' } = { id: 1 }, " +
				"tpl = `hello ${String(')')}`, " +
				'"quoted-fixture": qf, ' +
				"'single-quoted\\t\\u0041': sq, " +
				"trailing, " +
				"} = {}, testInfo) => {}",
		)();

		expect(extractFixtureParameterNames(fn)).toEqual([
			"ownerPage",
			"myOption",
			"computedDefault",
			"nested",
			"tpl",
			"quoted-fixture",
			"single-quoted\tA",
			"trailing",
		]);
	});

	it("returns undefined for non-destructured parameters or non-function inputs", () => {
		expect(
			extractFixtureParameterNames(async (fixtures: unknown) => {
				void fixtures;
			}),
		).toBeUndefined();
		expect(extractFixtureParameterNames((x: unknown) => x)).toBeUndefined();
		expect(extractFixtureParameterNames(null)).toBeUndefined();
		expect(extractFixtureParameterNames("not a fn")).toBeUndefined();
	});
});

describe("extractFixtureNameFromStepTitle", () => {
	it("extracts fixture names from modern and legacy Playwright titles including escapes", () => {
		expect(extractFixtureNameFromStepTitle('Fixture "seededOrg"')).toBe(
			"seededOrg",
		);
		expect(extractFixtureNameFromStepTitle(`Fixture 'foo "bar"'`)).toBe(
			'foo "bar"',
		);
		expect(extractFixtureNameFromStepTitle('Fixture "tab\\there"')).toBe(
			"tab\there",
		);
		expect(extractFixtureNameFromStepTitle("fixture: account")).toBe("account");
		expect(extractFixtureNameFromStepTitle("Before Hooks")).toBeUndefined();
	});
});

describe("analyzeFixtureSteps", () => {
	it("detects surviving worker fixtures across Before Hooks, custom beforeAll, and After Hooks (afterEach)", () => {
		const analysis = analyzeFixtureSteps([
			{
				title: "Before Hooks",
				category: "hook",
				steps: [
					{
						title: "seed via api",
						category: "hook",
						steps: [
							// Worker fixture set up in custom beforeAll (count 1 -> odd -> surviving)
							{
								title: 'Fixture "seededOrg"',
								category: "fixture",
								location: { file: "/app/fixtures.ts", line: 10, column: 1 },
							},
							// Test-scoped fixture set up + torn down in custom beforeAll (count 2 -> even -> NOT surviving)
							{
								title: 'Fixture "request"',
								category: "fixture",
							},
							{
								title: 'Fixture "request"',
								category: "fixture",
							},
						],
					},
					// Test-scoped fixture overridden twice (2 at locA + 2 at locB -> even -> NOT surviving)
					{
						title: 'Fixture "page"',
						category: "fixture",
					},
					// Teardown-only option fixtures directly under After Hooks (Playwright
					// omits setup steps for non-function option fixtures but still emits
					// teardown steps — must NOT be classified as worker-scoped!).
					{
						title: 'Fixture "viewport"',
						category: "fixture",
					},
					{
						title: 'Fixture "featureFlag"',
						category: "fixture",
						location: { file: "/app/fixtures.ts", line: 80, column: 1 },
					},
					{
						title: 'Fixture "page"',
						category: "fixture",
						location: { file: "/app/fixtures.ts", line: 50, column: 1 },
					},
					// Worker-scoped fixture overridden once (1 at locA + 1 at locB -> both odd -> surviving once)
					{
						title: 'Fixture "ownerAuth"',
						category: "fixture",
						location: { file: "/app/base.ts", line: 5, column: 1 },
					},
					{
						title: 'Fixture "ownerAuth"',
						category: "fixture",
						location: { file: "/app/fixtures.ts", line: 20, column: 1 },
					},
					// User boxed worker fixture (kept) vs Playwright internal boxed fixture (ignored)
					{
						title: 'Fixture "boxedWorkerSeed"',
						category: "fixture",
						group: "configuration",
						location: { file: "/app/fixtures.ts", line: 30, column: 1 },
					},
					{
						title: 'Fixture "_browserOptions"',
						category: "fixture",
						group: "internal",
					},
				],
			},
			{
				title: "After Hooks",
				category: "hook",
				steps: [
					// Worker fixture first set up in afterEach (count 1 -> odd -> surviving!)
					{
						title: "afterEach hook",
						category: "hook",
						steps: [
							{
								title: 'Fixture "lateWorker"',
								category: "fixture",
								location: { file: "/app/fixtures.ts", line: 70, column: 1 },
							},
						],
					},
					// Teardown-only option fixtures directly under After Hooks (Playwright
					// omits setup steps for non-function option fixtures but still emits
					// teardown steps — must NOT be classified as worker-scoped!).
					{
						title: 'Fixture "viewport"',
						category: "fixture",
					},
					{
						title: 'Fixture "featureFlag"',
						category: "fixture",
						location: { file: "/app/fixtures.ts", line: 80, column: 1 },
					},
					{
						title: 'Fixture "page"',
						category: "fixture",
						location: { file: "/app/fixtures.ts", line: 50, column: 1 },
					},
					{
						title: 'Fixture "page"',
						category: "fixture",
					},
				],
			},
		]);

		expect(analysis.survivingFixtures).toEqual([
			"seededOrg",
			"ownerAuth",
			"boxedWorkerSeed",
			"lateWorker",
		]);
		expect(analysis.hasWorkerCleanup).toBe(false);
	});

	it("excludes Worker Cleanup teardowns from nonCleanupFixtureNames and flags hasWorkerCleanup", () => {
		const analysis = analyzeFixtureSteps([
			{ title: "Before Hooks", category: "hook", steps: [] },
			{ title: "After Hooks", category: "hook", steps: [] },
			{
				title: "Worker Cleanup",
				category: "hook",
				steps: [
					{
						title: 'Fixture "seededOrg"',
						category: "fixture",
						location: { file: "/app/fixtures.ts", line: 10, column: 1 },
					},
				],
			},
		]);

		expect(analysis.hasWorkerCleanup).toBe(true);
		expect(analysis.nonCleanupFixtureNames.has("seededOrg")).toBe(false);
	});
});

describe("internal fixture filtering", () => {
	it("identifies playwright-opentelemetry internal fixture names without hiding built-ins", () => {
		for (const name of INTERNAL_FIXTURE_NAMES) {
			expect(isInternalFixtureName(name)).toBe(true);
		}
		expect(isInternalFixtureName("page")).toBe(false);
		expect(isInternalFixtureName("context")).toBe(false);
		expect(isInternalFixtureName("browser")).toBe(false);
		expect(isInternalFixtureName("seededOrg")).toBe(false);
	});

	it("identifies playwright-opentelemetry internal fixture file paths", () => {
		expect(
			isInternalFixtureFile(
				"/repo/playwright-opentelemetry/reporter/src/fixture/playwright-opentelemetry-fixture.ts",
			),
		).toBe(true);
		expect(
			isInternalFixtureFile(
				"/app/node_modules/playwright-opentelemetry/dist/fixture.mjs",
			),
		).toBe(true);
		expect(isInternalFixtureFile("/app/tests/fixtures.ts")).toBe(false);
	});
});

describe("parseFixtureDependenciesHandoff", () => {
	it("parses valid payloads and deduplicates arrays", () => {
		const parsed = parseFixtureDependenciesHandoff(
			JSON.stringify({
				workerId: "w-1",
				declaredFixtures: ["ownerPage", "ownerPage", "myOption"],
				reusedWorkerFixtures: ["seededOrg", "seededOrg"],
				executedBeforeAllHooks: [
					{
						title: "seed workspace",
						location: { file: "/app/a.spec.ts", line: 5, column: 1 },
					},
				],
				workerTestIndex: 2,
				workerStepInspectionAvailable: true,
			}),
		);
		expect(parsed).toEqual({
			workerId: "w-1",
			declaredFixtures: ["ownerPage", "myOption"],
			reusedWorkerFixtures: ["seededOrg"],
			executedBeforeAllHooks: [
				{
					title: "seed workspace",
					location: { file: "/app/a.spec.ts", line: 5, column: 1 },
				},
			],
			priorFileBeforeAllHistory: undefined,
			workerTestIndex: 2,
			workerStepInspectionAvailable: true,
		});
	});

	it("rejects malformed payloads", () => {
		expect(() => parseFixtureDependenciesHandoff("not-json")).toThrow();
		expect(() => parseFixtureDependenciesHandoff("[]")).toThrow();
		expect(() =>
			parseFixtureDependenciesHandoff(
				JSON.stringify({
					workerId: "",
					reusedWorkerFixtures: [],
					executedBeforeAllHooks: [],
					workerTestIndex: 0,
					workerStepInspectionAvailable: true,
				}),
			),
		).toThrow(/workerId/);
		expect(() =>
			parseFixtureDependenciesHandoff(
				JSON.stringify({
					workerId: "w-1",
					reusedWorkerFixtures: ["ok"],
					executedBeforeAllHooks: [],
					workerTestIndex: -1,
					workerStepInspectionAvailable: true,
				}),
			),
		).toThrow(/workerTestIndex/);
	});
});

describe("worker fixture dependency & precondition tracking", () => {
	beforeEach(() => {
		resetWorkerPreconditionState();
	});

	it("tracks worker fixtures (including boxed and afterEach-initialized), beforeAll hooks, and skips internal fixtures", () => {
		const beforeHooks1 = {
			title: "Before Hooks",
			category: "hook",
			steps: [
				{
					title: "seed workspace",
					category: "hook",
					endWallTime: 1050,
					stack: [{ file: "/app/tests/a.spec.ts", line: 5, column: 1 }],
					steps: [
						{
							title: 'Fixture "seededOrg"',
							category: "fixture",
							stack: [{ file: "/app/fixtures.ts", line: 10, column: 1 }],
						},
						{
							title: 'Fixture "tempBeforeAllHelper"',
							category: "fixture",
							stack: [{ file: "/app/fixtures.ts", line: 15, column: 1 }],
						},
						{
							title: 'Fixture "tempBeforeAllHelper"',
							category: "fixture",
							stack: [{ file: "/app/fixtures.ts", line: 15, column: 1 }],
						},
					],
				},
				// In-progress beforeEach hook (no endWallTime yet at begin time)
				{
					title: "beforeEach hook",
					category: "hook",
					steps: [],
				},
				// Modifier hook (must not be treated as beforeAll)
				{
					title: "skip modifier",
					category: "hook",
					endWallTime: 1060,
					steps: [],
				},
			] as unknown[],
		};
		const afterHooks1 = {
			title: "After Hooks",
			category: "hook",
			steps: [] as unknown[],
		};
		const steps1: unknown[] = [beforeHooks1];

		const testInfo1 = {
			testId: "t1",
			retry: 0,
			file: "/app/tests/a.spec.ts",
			fn: async ({
				ownerPage,
				myOption,
				boxedWorkerSeed,
				testTraceContext,
			}: Record<string, unknown>) => {
				void ownerPage;
				void myOption;
				void boxedWorkerSeed;
				void testTraceContext;
			},
			_steps: steps1,
		};

		const session1 = beginFixtureDependencyTracking(testInfo1, {
			trackPriorBeforeAllHistory: true,
		})!;
		expect(session1).toBeDefined();

		beforeHooks1.steps.push(
			{
				title: 'Fixture "testTraceContext"',
				category: "fixture",
				stack: [
					{
						file: "/repo/playwright-opentelemetry/src/fixture/playwright-opentelemetry-fixture.ts",
						line: 150,
						column: 1,
					},
				],
			},
			{
				title: 'Fixture "_browserOptions"',
				category: "fixture",
				group: "internal",
			},
			{
				title: 'Fixture "browser"',
				category: "fixture",
			},
			{
				title: 'Fixture "browser"',
				category: "fixture",
				stack: [
					{
						file: "/repo/playwright-opentelemetry/dist/fixture.mjs",
						line: 120,
						column: 1,
					},
				],
			},
			{
				title: 'Fixture "ownerAuth"',
				category: "fixture",
				stack: [{ file: "/app/fixtures.ts", line: 25, column: 1 }],
			},
			{
				title: 'Fixture "boxedWorkerSeed"',
				category: "fixture",
				group: "configuration",
				stack: [{ file: "/app/fixtures.ts", line: 35, column: 1 }],
			},
			{
				title: 'Fixture "ownerPage"',
				category: "fixture",
				stack: [{ file: "/app/fixtures.ts", line: 45, column: 1 }],
			},
			{
				title: 'Fixture "earlyAutoTest"',
				category: "fixture",
				stack: [{ file: "/app/fixtures.ts", line: 5, column: 1 }],
			},
		);
		afterHooks1.steps.push(
			{
				title: 'Fixture "ownerPage"',
				category: "fixture",
				stack: [{ file: "/app/fixtures.ts", line: 45, column: 1 }],
			},
			// Worker fixture first set up inside afterEach hook nested under After Hooks
			{
				title: "afterEach hook",
				category: "hook",
				steps: [
					{
						title: 'Fixture "lateWorker"',
						category: "fixture",
						stack: [{ file: "/app/fixtures.ts", line: 70, column: 1 }],
					},
				],
			},
		);
		steps1.push(afterHooks1);

		const handoff1 = finishFixtureDependencyTracking(session1, testInfo1);
		expect(handoff1).toEqual({
			workerId: session1.workerId,
			declaredFixtures: ["ownerPage", "myOption", "boxedWorkerSeed"],
			reusedWorkerFixtures: [],
			executedBeforeAllHooks: [
				{
					title: "seed workspace",
					location: { file: "/app/tests/a.spec.ts", line: 5, column: 1 },
				},
			],
			workerTestIndex: 0,
			workerStepInspectionAvailable: true,
		});

		// Simulate earlyAutoTest tearing down AFTER testTraceContext finished
		afterHooks1.steps.push({
			title: 'Fixture "earlyAutoTest"',
			category: "fixture",
			stack: [{ file: "/app/fixtures.ts", line: 5, column: 1 }],
		});

		// Test #2 in the same worker
		const testInfo2 = {
			testId: "t2",
			retry: 0,
			file: "/app/tests/a.spec.ts",
			fn: async ({ ownerPage }: Record<string, unknown>) => {
				void ownerPage;
			},
			_steps: [
				{
					title: "Before Hooks",
					category: "hook",
					steps: [
						{
							title: 'Fixture "ownerPage"',
							category: "fixture",
							stack: [{ file: "/app/fixtures.ts", line: 45, column: 1 }],
						},
					],
				},
				{
					title: "After Hooks",
					category: "hook",
					steps: [
						{
							title: 'Fixture "ownerPage"',
							category: "fixture",
							stack: [{ file: "/app/fixtures.ts", line: 45, column: 1 }],
						},
					],
				},
			],
		};

		const session2 = beginFixtureDependencyTracking(testInfo2, {
			trackPriorBeforeAllHistory: true,
		})!;
		const handoff2 = finishFixtureDependencyTracking(session2, testInfo2);
		expect(handoff2).toEqual({
			workerId: session1.workerId,
			declaredFixtures: ["ownerPage"],
			reusedWorkerFixtures: [
				"seededOrg",
				"browser",
				"ownerAuth",
				"boxedWorkerSeed",
				"lateWorker",
			],
			executedBeforeAllHooks: [],
			priorFileBeforeAllHistory: [
				{
					testId: "t1",
					hooks: [
						{
							title: "seed workspace",
							location: { file: "/app/tests/a.spec.ts", line: 5, column: 1 },
						},
					],
				},
			],
			workerTestIndex: 1,
			workerStepInspectionAvailable: true,
		});
	});

	it("omits priorFileBeforeAllHistory when trackPriorBeforeAllHistory is false (file-handoff mode)", () => {
		const testInfo1 = {
			testId: "t1",
			retry: 0,
			file: "/app/tests/a.spec.ts",
			fn: async () => {},
			_steps: [
				{
					title: "Before Hooks",
					category: "hook",
					steps: [
						{
							title: "seed workspace",
							category: "hook",
							endWallTime: 1000,
							stack: [{ file: "/app/tests/a.spec.ts", line: 5, column: 1 }],
							steps: [],
						},
					],
				},
			],
		};
		const s1 = beginFixtureDependencyTracking(testInfo1)!;
		finishFixtureDependencyTracking(s1, testInfo1);

		const testInfo2 = {
			testId: "t2",
			retry: 0,
			file: "/app/tests/a.spec.ts",
			fn: async () => {},
			_steps: [{ title: "Before Hooks", category: "hook", steps: [] }],
		};
		const s2 = beginFixtureDependencyTracking(testInfo2)!;
		const handoff2 = finishFixtureDependencyTracking(s2, testInfo2);
		expect(handoff2.priorFileBeforeAllHistory).toBeUndefined();
	});

	it("evicts a previously tracked fixture when a later test emits a teardown step for it under After Hooks", () => {
		const testInfo1 = {
			testId: "t1",
			retry: 0,
			file: "/app/tests/a.spec.ts",
			fn: async () => {},
			_steps: [
				{
					title: "Before Hooks",
					category: "hook",
					steps: [
						{
							title: "beforeAll hook",
							category: "hook",
							endWallTime: 1000,
							steps: [
								{
									title: 'Fixture "featureFlag"',
									category: "fixture",
									stack: [{ file: "/app/fixtures.ts", line: 10, column: 1 }],
								},
							],
						},
					],
				},
			],
		};
		const s1 = beginFixtureDependencyTracking(testInfo1)!;
		finishFixtureDependencyTracking(s1, testInfo1);

		// Test #2 uses `featureFlag`, emitting a teardown-only step under After Hooks
		const testInfo2 = {
			testId: "t2",
			retry: 0,
			file: "/app/tests/a.spec.ts",
			fn: async ({ featureFlag }: Record<string, unknown>) => {
				void featureFlag;
			},
			_steps: [
				{ title: "Before Hooks", category: "hook", steps: [] },
				{
					title: "After Hooks",
					category: "hook",
					steps: [
						{
							title: 'Fixture "featureFlag"',
							category: "fixture",
							stack: [{ file: "/app/fixtures.ts", line: 10, column: 1 }],
						},
					],
				},
			],
		};
		const s2 = beginFixtureDependencyTracking(testInfo2)!;
		const h2 = finishFixtureDependencyTracking(s2, testInfo2);
		expect(h2.reusedWorkerFixtures).toEqual([]);

		// Test #3 also no longer sees `featureFlag`
		const testInfo3 = {
			testId: "t3",
			retry: 0,
			file: "/app/tests/a.spec.ts",
			fn: async () => {},
			_steps: [{ title: "Before Hooks", category: "hook", steps: [] }],
		};
		const s3 = beginFixtureDependencyTracking(testInfo3)!;
		const h3 = finishFixtureDependencyTracking(s3, testInfo3);
		expect(h3.reusedWorkerFixtures).toEqual([]);
	});

	it("skips tracking when invoked inside a beforeAll hook (preventing double index/handoff)", () => {
		const inBeforeAllTestInfo = {
			testId: "t1",
			retry: 0,
			file: "/app/tests/a.spec.ts",
			fn: async ({ ownerPage }: Record<string, unknown>) => {
				void ownerPage;
			},
			_currentHookType: () => "beforeAll",
			_steps: [],
		};
		expect(beginFixtureDependencyTracking(inBeforeAllTestInfo)).toBeUndefined();

		const realTestInfo = {
			testId: "t1",
			retry: 0,
			file: "/app/tests/a.spec.ts",
			fn: async ({ ownerPage }: Record<string, unknown>) => {
				void ownerPage;
			},
			_currentHookType: () => undefined,
			_steps: [{ title: "Before Hooks", category: "hook", steps: [] }],
		};
		const session = beginFixtureDependencyTracking(realTestInfo)!;
		expect(session.workerTestIndex).toBe(0);
		// Second invocation for the exact same (testId, retry) is also ignored
		expect(beginFixtureDependencyTracking(realTestInfo)).toBeUndefined();
	});

	it("clears tracked worker state after Worker Cleanup", () => {
		const testInfo1 = {
			testId: "t1",
			retry: 0,
			file: "/app/tests/a.spec.ts",
			fn: async ({ seededOrg }: Record<string, unknown>) => {
				void seededOrg;
			},
			_steps: [
				{
					title: "Before Hooks",
					category: "hook",
					steps: [
						{
							title: 'Fixture "seededOrg"',
							category: "fixture",
							stack: [{ file: "/app/fixtures.ts", line: 10, column: 1 }],
						},
					],
				},
				{ title: "After Hooks", category: "hook", steps: [] },
				{ title: "Worker Cleanup", category: "hook", steps: [] },
			],
		};
		const s1 = beginFixtureDependencyTracking(testInfo1)!;
		finishFixtureDependencyTracking(s1, testInfo1);

		const testInfo2 = {
			testId: "t2",
			retry: 0,
			file: "/app/tests/a.spec.ts",
			fn: async ({ seededOrg }: Record<string, unknown>) => {
				void seededOrg;
			},
			_steps: [{ title: "Before Hooks", category: "hook", steps: [] }],
		};
		const s2 = beginFixtureDependencyTracking(testInfo2)!;
		const handoff2 = finishFixtureDependencyTracking(s2, testInfo2);
		expect(handoff2.reusedWorkerFixtures).toEqual([]);
	});

	it("degrades gracefully when testInfo._steps is unavailable", () => {
		const testInfo = {
			testId: "t1",
			retry: 0,
			file: "/app/tests/a.spec.ts",
			fn: async ({ ownerPage, testTraceContext }: Record<string, unknown>) => {
				void ownerPage;
				void testTraceContext;
			},
		};
		const session = beginFixtureDependencyTracking(testInfo)!;
		const handoff = finishFixtureDependencyTracking(session, testInfo);
		expect(handoff).toEqual({
			workerId: session.workerId,
			declaredFixtures: ["ownerPage"],
			reusedWorkerFixtures: [],
			executedBeforeAllHooks: [],
			workerTestIndex: 0,
			workerStepInspectionAvailable: false,
		});
	});

	it("writes handoff files unconditionally in file mode and respects retention in attachFixtureData mode", async () => {
		const outputDir = temporaryOutputDir();
		const handoff: FixtureDependenciesHandoff = {
			workerId: "w-1",
			declaredFixtures: ["ownerPage"],
			reusedWorkerFixtures: ["seededOrg"],
			executedBeforeAllHooks: [],
			workerTestIndex: 1,
			workerStepInspectionAvailable: true,
		};
		const attach = vi.fn(async () => {});
		const testInfo = {
			project: { outputDir } as never,
			testId: "test-1",
			retry: 0,
			status: "passed" as const,
			expectedStatus: "passed" as const,
			attach,
		};

		// File handoff mode writes even under retain-on-failure (reporter cleans up in onTestEnd)
		const fileConfig = resolvePlaywrightOpentelemetryConfig({
			storeTraceZip: true,
			trace: "retain-on-failure",
		});
		await handOffFixtureDependencies(handoff, fileConfig, {
			trace: "retain-on-failure",
			testInfo,
		});
		const filePath = path.join(
			fixtureHandoffDir(outputDir, "test-1", 0),
			FIXTURE_DEPENDENCIES_HANDOFF_FILE,
		);
		expect(JSON.parse(await fs.readFile(filePath, "utf-8"))).toEqual(handoff);
		expect(attach).not.toHaveBeenCalled();

		// attachFixtureData mode attaches when retained
		const attachConfig = resolvePlaywrightOpentelemetryConfig({
			storeTraceZip: true,
			attachFixtureData: true,
		});
		await handOffFixtureDependencies(handoff, attachConfig, {
			trace: "on",
			testInfo,
		});
		expect(attach).toHaveBeenCalledWith(FIXTURE_DEPENDENCIES_ATTACHMENT_NAME, {
			body: JSON.stringify(handoff),
			contentType: "application/json",
		});

		// attachFixtureData skips attachment when test is not retained
		attach.mockClear();
		const retainOnFailureAttachConfig = resolvePlaywrightOpentelemetryConfig({
			storeTraceZip: true,
			attachFixtureData: true,
			trace: "retain-on-failure",
		});
		await handOffFixtureDependencies(handoff, retainOnFailureAttachConfig, {
			trace: "retain-on-failure",
			testInfo,
		});
		expect(attach).not.toHaveBeenCalled();
	});
});

describe("PlaywrightOpentelemetryReporter - fixture dependencies & worker preconditions", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("emits fixture dependency and worker reuse attributes from handoff files and cleans them up", async () => {
		const outputDir = temporaryOutputDir();
		const handoffDir = fixtureHandoffDir(outputDir, "test-handoff-1", 0);
		await fs.mkdir(handoffDir, { recursive: true });
		await fs.writeFile(
			path.join(handoffDir, FIXTURE_DEPENDENCIES_HANDOFF_FILE),
			JSON.stringify({
				workerId: "worker-a",
				declaredFixtures: ["ownerPage", "myOption", "boxedHelper"],
				reusedWorkerFixtures: ["seededOrg", "ownerAuth"],
				executedBeforeAllHooks: [],
				workerTestIndex: 1,
				workerStepInspectionAvailable: true,
			}),
		);

		await runReporterTest({
			config: { outputDir },
			test: { id: "test-handoff-1", title: "reused worker test" },
		});

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const testSpan = spans.find((span) => span.name === TEST_SPAN_NAME)!;
		expect(testSpan.attributes).toEqual(
			expect.objectContaining({
				[ATTR_TEST_FIXTURES]: ["ownerPage", "myOption", "boxedHelper"],
				[ATTR_WORKER_REUSED_FIXTURES]: ["seededOrg", "ownerAuth"],
				[ATTR_WORKER_TEST_INDEX]: 1,
			}),
		);
		expect(existsSync(fixtureHandoffRoot(outputDir))).toBe(false);
	});

	it("warns and ignores a malformed fixture-dependencies handoff attachment", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await runReporterTest({
				test: { title: "malformed handoff" },
				result: {
					attachments: [
						retainedTraceAttachment(),
						{
							name: FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
							contentType: "application/json",
							body: Buffer.from("{bad json"),
						},
					],
					steps: [
						{
							title: "Before Hooks",
							category: "hook",
							steps: [
								{
									title: 'Fixture "autoHooked"',
									category: "fixture",
								},
							],
						},
					],
				},
			});

			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining(FIXTURE_DEPENDENCIES_ATTACHMENT_NAME),
			);
			const [spans] = vi.mocked(sendSpans).mock.calls[0];
			const testSpan = spans.find((span) => span.name === TEST_SPAN_NAME)!;
			expect(testSpan.attributes).not.toHaveProperty(ATTR_TEST_FIXTURES);
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("attributes file-level, outer-describe, anonymous-describe, same-titled describe, and duplicate-title beforeAll hooks accurately", async () => {
		const reporter = new PlaywrightOpentelemetryReporter();
		const outputDir = temporaryOutputDir();
		const file = "/tests/suites.spec.ts";

		const fileSuite = makeSuite("file", "suites.spec.ts", {
			location: { file, line: 1 },
			outputDir,
		});
		const describeA = makeSuite("describe", "A", {
			parent: fileSuite,
			location: { file, line: 10 },
		});
		const describeA1 = makeSuite("describe", "A1", {
			parent: describeA,
			location: { file, line: 15 },
		});
		const describeB = makeSuite("describe", "B", {
			parent: fileSuite,
			location: { file, line: 30 },
		});
		const anonDescribe = makeSuite("describe", "", {
			parent: fileSuite,
			location: { file, line: 40 },
		});
		const dup1 = makeSuite("describe", "dup", {
			parent: fileSuite,
			location: { file, line: 50 },
		});
		const dup2 = makeSuite("describe", "dup", {
			parent: fileSuite,
			location: { file, line: 60 },
		});

		reporter.onBegin(buildConfig({ outputDir }), {
			allTests: () => [],
		} as never);

		const runOne = (
			test: TestCase,
			index: number,
			executedBeforeAllHooks: FixtureDependenciesHandoff["executedBeforeAllHooks"],
		) => {
			const result = buildTestResult({
				attachments: [
					retainedTraceAttachment(),
					{
						name: FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
						contentType: "application/json",
						body: Buffer.from(
							JSON.stringify({
								workerId: "worker-suite-test",
								declaredFixtures: [],
								reusedWorkerFixtures: [],
								executedBeforeAllHooks,
								workerTestIndex: index,
								workerStepInspectionAvailable: true,
							}),
						),
					},
				],
			});
			Object.assign(result, { workerIndex: 0 });
			reporter.onTestEnd(test, result);
		};

		// 0: a11 inside A > A1 executes file-level beforeAll (line 3) AND describe A's beforeAll (line 12)
		runOne(makeTestInSuite("t0", "a11", describeA1, 18), 0, [
			{ title: "beforeAll hook", location: { file, line: 3, column: 1 } },
			{ title: "beforeAll hook", location: { file, line: 12, column: 1 } },
		]);
		// 1: a2 directly in A -> A1 exited, A & file still active -> BOTH hooks reused (2 distinct entries!)
		runOne(makeTestInSuite("t1", "a2", describeA, 25), 1, []);
		// 2: b1 in B -> A exited, file still active -> file's hook reused, B runs its own beforeAll (line 32)
		runOne(makeTestInSuite("t2", "b1", describeB, 35), 2, [
			{ title: "beforeAll hook", location: { file, line: 32, column: 1 } },
		]);
		// 3: anon1 in anonymous describe -> B exited, file still active, anon runs "anon seed" (line 42)
		runOne(makeTestInSuite("t3", "anon1", anonDescribe, 44), 3, [
			{ title: "anon seed", location: { file, line: 42, column: 1 } },
		]);
		// 4: top-level test after anonymous describe -> anonDescribe exited! Only file's hook stays active!
		runOne(makeTestInSuite("t4", "afterAnon", fileSuite, 48), 4, []);
		// 5: dup1 runs "dup seed" (line 52)
		runOne(makeTestInSuite("t5", "d1", dup1, 54), 5, [
			{ title: "dup seed", location: { file, line: 52, column: 1 } },
		]);
		// 6: dup2 (same title "dup", different Suite object!) -> dup1 exited! Only file's hook stays active!
		runOne(makeTestInSuite("t6", "d2", dup2, 64), 6, []);

		await reporter.onEnd({} as never);

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const byTitle = new Map(
			spans
				.filter((span) => span.name === TEST_SPAN_NAME)
				.map((span) => [String(span.attributes["test.case.title"]), span]),
		);

		expect(byTitle.get("a11")!.attributes).not.toHaveProperty(
			ATTR_WORKER_REUSED_BEFORE_ALL,
		);
		expect(
			byTitle.get("a2")!.attributes[ATTR_WORKER_REUSED_BEFORE_ALL],
		).toEqual(["beforeAll hook", "beforeAll hook"]);
		expect(
			byTitle.get("b1")!.attributes[ATTR_WORKER_REUSED_BEFORE_ALL],
		).toEqual(["beforeAll hook"]);
		expect(
			byTitle.get("anon1")!.attributes[ATTR_WORKER_REUSED_BEFORE_ALL],
		).toEqual(["beforeAll hook"]);
		expect(
			byTitle.get("afterAnon")!.attributes[ATTR_WORKER_REUSED_BEFORE_ALL],
		).toEqual(["beforeAll hook"]);
		expect(
			byTitle.get("d1")!.attributes[ATTR_WORKER_REUSED_BEFORE_ALL],
		).toEqual(["beforeAll hook"]);
		expect(
			byTitle.get("d2")!.attributes[ATTR_WORKER_REUSED_BEFORE_ALL],
		).toEqual(["beforeAll hook"]);
	});

	it("keeps worker index and reused fixtures consistent when a later test has no handoff (e.g. throwing beforeAll)", async () => {
		const reporter = new PlaywrightOpentelemetryReporter();
		const outputDir = temporaryOutputDir();
		const file = "/tests/beforeall-fail.spec.ts";
		const fileSuite = makeSuite("file", "beforeall-fail.spec.ts", {
			location: { file, line: 1 },
			outputDir,
		});
		reporter.onBegin(buildConfig({ outputDir }), {
			allTests: () => [],
		} as never);

		// Test #1 & #2 have handoffs on workerIndex 0; test #1 initializes worker fixture `wf`
		const r1 = buildTestResult({
			startTime: new Date("2025-11-06T10:00:00.000Z"),
			duration: 500,
			steps: [
				{
					title: "Before Hooks",
					category: "hook",
					steps: [
						{
							title: 'Fixture "wf"',
							category: "fixture",
							location: { file: "/tests/f.ts", line: 1 },
						},
					],
				},
			],
			attachments: [
				retainedTraceAttachment(),
				{
					name: FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
					contentType: "application/json",
					body: Buffer.from(
						JSON.stringify({
							workerId: "w-1",
							declaredFixtures: ["wf"],
							reusedWorkerFixtures: [],
							executedBeforeAllHooks: [],
							workerTestIndex: 0,
							workerStepInspectionAvailable: true,
						}),
					),
				},
			],
		});
		Object.assign(r1, { workerIndex: 0 });
		reporter.onTestEnd(makeTestInSuite("t1", "pass 1", fileSuite, 10), r1);

		const r2 = buildTestResult({
			startTime: new Date("2025-11-06T10:00:01.000Z"),
			duration: 500,
			attachments: [
				retainedTraceAttachment(),
				{
					name: FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
					contentType: "application/json",
					body: Buffer.from(
						JSON.stringify({
							workerId: "w-1",
							declaredFixtures: ["wf"],
							reusedWorkerFixtures: ["wf"],
							executedBeforeAllHooks: [],
							workerTestIndex: 1,
							workerStepInspectionAvailable: true,
						}),
					),
				},
			],
		});
		Object.assign(r2, { workerIndex: 0 });
		reporter.onTestEnd(makeTestInSuite("t2", "pass 2", fileSuite, 20), r2);

		// Test #3 has NO handoff (e.g. beforeAll threw before testTraceContext ran)
		const r3 = buildTestResult({
			status: "failed",
			startTime: new Date("2025-11-06T10:00:02.000Z"),
			duration: 500,
			attachments: [retainedTraceAttachment()],
			steps: [
				{
					title: "Worker Cleanup",
					category: "hook",
					steps: [
						{
							title: 'Fixture "wf"',
							category: "fixture",
							location: { file: "/tests/f.ts", line: 1 },
						},
					],
				},
			],
		});
		Object.assign(r3, { workerIndex: 0 });
		reporter.onTestEnd(
			makeTestInSuite("t3", "beforeAll throws", fileSuite, 30),
			r3,
		);

		await reporter.onEnd({} as never);

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const testSpans = spans.filter((span) => span.name === TEST_SPAN_NAME);
		expect(testSpans[2].attributes[ATTR_WORKER_TEST_INDEX]).toBe(2);
		expect(testSpans[2].attributes[ATTR_WORKER_REUSED_FIXTURES]).toEqual([
			"wf",
		]);
	});

	it("isolates shards with identical workerIndex: 0 in merge-reports via unique workerId", async () => {
		const reporter = new PlaywrightOpentelemetryReporter();
		const outputDir = temporaryOutputDir();
		const file = "/tests/sharded.spec.ts";
		const fileSuite = makeSuite("file", "sharded.spec.ts", {
			location: { file, line: 1 },
			outputDir,
		});
		reporter.onBegin(buildConfig({ outputDir }), {
			allTests: () => [],
		} as never);

		// Shard 1 worker 0 runs test 1 with beforeAll("shard1 seed")
		const r1 = buildTestResult({
			attachments: [
				retainedTraceAttachment(),
				{
					name: FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
					contentType: "application/json",
					body: Buffer.from(
						JSON.stringify({
							workerId: "shard-1-worker-0",
							declaredFixtures: ["page"],
							reusedWorkerFixtures: [],
							executedBeforeAllHooks: [
								{
									title: "shard1 seed",
									location: { file, line: 3, column: 1 },
								},
							],
							workerTestIndex: 0,
							workerStepInspectionAvailable: true,
						}),
					),
				},
			],
		});
		Object.assign(r1, { workerIndex: 0 });
		reporter.onTestEnd(
			makeTestInSuite("s1t1", "shard 1 test", fileSuite, 10),
			r1,
		);

		// Shard 2 worker 0 (same workerIndex: 0, different workerId!) must NOT inherit shard 1's beforeAll
		const r2 = buildTestResult({
			startTime: new Date("2025-11-06T10:00:01.000Z"),
			duration: 500,
			attachments: [
				retainedTraceAttachment(),
				{
					name: FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
					contentType: "application/json",
					body: Buffer.from(
						JSON.stringify({
							workerId: "shard-2-worker-0",
							declaredFixtures: ["page"],
							reusedWorkerFixtures: [],
							executedBeforeAllHooks: [],
							workerTestIndex: 0,
							workerStepInspectionAvailable: true,
						}),
					),
				},
			],
		});
		Object.assign(r2, { workerIndex: 0 });
		reporter.onTestEnd(
			makeTestInSuite("s2t1", "shard 2 test", fileSuite, 20),
			r2,
		);

		await reporter.onEnd({} as never);

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const testSpans = spans.filter((span) => span.name === TEST_SPAN_NAME);
		expect(testSpans[1].attributes[ATTR_WORKER_TEST_INDEX]).toBe(0);
		expect(testSpans[1].attributes).not.toHaveProperty(
			ATTR_WORKER_REUSED_BEFORE_ALL,
		);
	});

	it("reconstructs beforeAll reuse from priorFileBeforeAllHistory when earlier passing test was not attached under retain-on-failure", async () => {
		const reporter = new PlaywrightOpentelemetryReporter();
		const outputDir = temporaryOutputDir();
		const file = "/tests/retain.spec.ts";
		const otelConfig = {
			otlpEndpoint: { url: "http://localhost:4317/v1/traces" },
			trace: "retain-on-failure",
			attachFixtureData: true,
			debug: false,
		};
		const fileSuite = makeSuite("file", "retain.spec.ts", {
			location: { file, line: 1 },
			outputDir,
			otelConfig,
		});
		const describeA = makeSuite("describe", "Suite A", {
			parent: fileSuite,
			location: { file, line: 5 },
		});
		reporter.onBegin(buildConfig({ outputDir }), {
			allTests: () => [],
		} as never);

		// Test #1 passed -> NOT retained, NO attachment
		const r1 = buildTestResult({ status: "passed", attachments: [] });
		Object.assign(r1, { workerIndex: 0 });
		reporter.onTestEnd(makeTestInSuite("t1", "passing 1", describeA, 10), r1);

		// Test #2 failed -> retained, attaches handoff with priorFileBeforeAllHistory
		const r2 = buildTestResult({
			status: "failed",
			attachments: [
				retainedTraceAttachment(),
				{
					name: FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
					contentType: "application/json",
					body: Buffer.from(
						JSON.stringify({
							workerId: "w-retain",
							declaredFixtures: ["ownerPage"],
							reusedWorkerFixtures: ["seededOrg"],
							executedBeforeAllHooks: [],
							priorFileBeforeAllHistory: [
								{
									testId: "t1",
									hooks: [
										{
											title: "seed suite A",
											location: { file, line: 7, column: 1 },
										},
									],
								},
							],
							workerTestIndex: 1,
							workerStepInspectionAvailable: true,
						}),
					),
				},
			],
		});
		Object.assign(r2, { workerIndex: 0 });
		reporter.onTestEnd(makeTestInSuite("t2", "failing 2", describeA, 20), r2);

		await reporter.onEnd({} as never);

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const testSpans = spans.filter((span) => span.name === TEST_SPAN_NAME);
		expect(testSpans).toHaveLength(1);
		expect(testSpans[0].attributes).toEqual(
			expect.objectContaining({
				[ATTR_TEST_FIXTURES]: ["ownerPage"],
				[ATTR_WORKER_REUSED_FIXTURES]: ["seededOrg"],
				[ATTR_WORKER_REUSED_BEFORE_ALL]: ["seed suite A"],
				[ATTR_WORKER_TEST_INDEX]: 1,
			}),
		);
	});

	it("falls back to reporter-side odd-occurrence step tracking when fixture handoff is absent", async () => {
		const reporter = new PlaywrightOpentelemetryReporter();
		const outputDir = temporaryOutputDir();
		const otelConfig = {
			otlpEndpoint: { url: "http://localhost:4317/v1/traces" },
			debug: false,
		};
		reporter.onBegin(buildConfig({ outputDir }), {
			allTests: () => [],
		} as never);

		const file = "/tests/a.spec.ts";
		const fileSuite = makeSuite("file", "a.spec.ts", {
			location: { file, line: 1 },
			outputDir,
			otelConfig,
		});
		const suite = makeSuite("describe", "Suite", {
			parent: fileSuite,
			location: { file, line: 5 },
		});

		const result1 = buildTestResult({
			startTime: new Date("2025-11-06T10:00:00.000Z"),
			duration: 500,
			steps: [
				{
					title: "Before Hooks",
					category: "hook",
					steps: [
						{
							title: "beforeAll hook",
							category: "hook",
							location: { file, line: 7 },
							steps: [
								// Test-scoped request inside beforeAll (setup + teardown = even -> NOT worker!)
								{ title: 'Fixture "request"', category: "fixture" },
								{ title: 'Fixture "request"', category: "fixture" },
							],
						},
						{
							title: 'Fixture "seededOrg"',
							category: "fixture",
							location: { file: "/tests/fixtures.ts", line: 5 },
						},
						{
							title: 'Fixture "ownerPage"',
							category: "fixture",
							location: { file: "/tests/fixtures.ts", line: 12 },
						},
					],
				},
				{
					title: "After Hooks",
					category: "hook",
					steps: [
						{
							title: 'Fixture "ownerPage"',
							category: "fixture",
							location: { file: "/tests/fixtures.ts", line: 12 },
						},
					],
				},
			],
		});
		Object.assign(result1, { workerIndex: 0 });
		reporter.onTestEnd(makeTestInSuite("t1", "first", suite, 10), result1);

		const result2 = buildTestResult({
			startTime: new Date("2025-11-06T10:00:01.000Z"),
			duration: 500,
			steps: [
				{
					title: "Before Hooks",
					category: "hook",
					steps: [
						{
							title: 'Fixture "ownerPage"',
							category: "fixture",
							location: { file: "/tests/fixtures.ts", line: 12 },
						},
					],
				},
				{
					title: "After Hooks",
					category: "hook",
					steps: [
						{
							title: 'Fixture "ownerPage"',
							category: "fixture",
							location: { file: "/tests/fixtures.ts", line: 12 },
						},
					],
				},
			],
		});
		Object.assign(result2, { workerIndex: 0 });
		reporter.onTestEnd(makeTestInSuite("t2", "second", suite, 20), result2);

		// Test #3 is expected-to-fail (`test.fail()`): worker continues without resetting!
		const result3 = buildTestResult({
			status: "failed",
			startTime: new Date("2025-11-06T10:00:02.000Z"),
			duration: 500,
			steps: [],
		});
		Object.assign(result3, { workerIndex: 0 });
		reporter.onTestEnd(
			makeTestInSuite("t3", "expected fail", suite, 30, "failed"),
			result3,
		);

		// Test #4 after expected fail still sees reused worker fixtures & beforeAll
		const result4 = buildTestResult({
			startTime: new Date("2025-11-06T10:00:03.000Z"),
			duration: 500,
			steps: [],
		});
		Object.assign(result4, { workerIndex: 0 });
		reporter.onTestEnd(
			makeTestInSuite("t4", "after expected fail", suite, 40),
			result4,
		);

		await reporter.onEnd({} as never);

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const testSpans = spans.filter((span) => span.name === TEST_SPAN_NAME);
		expect(testSpans).toHaveLength(4);

		// Reporter-only mode omits playwright.test.fixtures (no misleading backfill)
		expect(testSpans[0].attributes).not.toHaveProperty(ATTR_TEST_FIXTURES);
		expect(testSpans[0].attributes[ATTR_WORKER_TEST_INDEX]).toBe(0);
		expect(testSpans[0].attributes).not.toHaveProperty(
			ATTR_WORKER_REUSED_FIXTURES,
		);

		expect(testSpans[1].attributes).not.toHaveProperty(ATTR_TEST_FIXTURES);
		expect(testSpans[1].attributes[ATTR_WORKER_TEST_INDEX]).toBe(1);
		expect(testSpans[1].attributes[ATTR_WORKER_REUSED_FIXTURES]).toEqual([
			"seededOrg",
		]);
		expect(testSpans[1].attributes[ATTR_WORKER_REUSED_BEFORE_ALL]).toEqual([
			"beforeAll hook",
		]);

		expect(testSpans[3].attributes[ATTR_WORKER_TEST_INDEX]).toBe(3);
		expect(testSpans[3].attributes[ATTR_WORKER_REUSED_FIXTURES]).toEqual([
			"seededOrg",
		]);
		expect(testSpans[3].attributes[ATTR_WORKER_REUSED_BEFORE_ALL]).toEqual([
			"beforeAll hook",
		]);
	});

	it("resets fallback worker state when a test fails unexpectedly without Worker Cleanup", async () => {
		const reporter = new PlaywrightOpentelemetryReporter();
		const outputDir = temporaryOutputDir();
		const otelConfig = {
			otlpEndpoint: { url: "http://localhost:4317/v1/traces" },
			debug: false,
		};
		reporter.onBegin(buildConfig({ outputDir }), {
			allTests: () => [],
		} as never);

		const t1 = buildTestCase(
			{ id: "f1", title: "fails" },
			outputDir,
			otelConfig,
		);
		const r1 = buildTestResult({
			status: "failed",
			steps: [
				{
					title: "Before Hooks",
					category: "hook",
					steps: [{ title: 'Fixture "seededOrg"', category: "fixture" }],
				},
			],
		});
		Object.assign(r1, { workerIndex: 0 });
		reporter.onTestEnd(t1, r1);

		const t2 = buildTestCase(
			{ id: "f2", title: "after fail" },
			outputDir,
			otelConfig,
		);
		const r2 = buildTestResult({ steps: [] });
		Object.assign(r2, { workerIndex: 0 });
		reporter.onTestEnd(t2, r2);

		await reporter.onEnd({} as never);

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const testSpans = spans.filter((span) => span.name === TEST_SPAN_NAME);
		expect(testSpans[1].attributes[ATTR_WORKER_TEST_INDEX]).toBe(0);
		expect(testSpans[1].attributes).not.toHaveProperty(
			ATTR_WORKER_REUSED_FIXTURES,
		);
	});

	it("attributes a beforeAll declared after a nested describe to the outer suite", async () => {
		const reporter = new PlaywrightOpentelemetryReporter();
		const outputDir = temporaryOutputDir();
		const file = "/tests/after-nested.spec.ts";

		const fileSuite = makeSuite("file", "after-nested.spec.ts", {
			location: { file, line: 1, column: 1 },
			outputDir,
		});
		const describeA = makeSuite("describe", "A", {
			parent: fileSuite,
			location: { file, line: 2, column: 1 },
		});
		const describeB = makeSuite("describe", "B", {
			parent: describeA,
			location: { file, line: 3, column: 2 },
		});
		const t1 = makeTestInSuite("t1", "t1", describeB, 4);
		// beforeAll("hA") is at line 6, col 2 (after B's test at line 4, same col as B)
		const t2 = makeTestInSuite("t2", "t2", describeA, 7);
		const t3 = makeTestInSuite("t3", "t3", describeA, 8);

		reporter.onBegin(buildConfig({ outputDir }), {
			allTests: () => [],
		} as never);

		const runOne = (
			test: TestCase,
			index: number,
			executedBeforeAllHooks: FixtureDependenciesHandoff["executedBeforeAllHooks"],
		) => {
			const result = buildTestResult({
				startTime: new Date(1_700_000_000_000 + index * 2000),
				duration: 100,
				attachments: [
					retainedTraceAttachment(),
					{
						name: FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
						contentType: "application/json",
						body: Buffer.from(
							JSON.stringify({
								workerId: "w-after-nested",
								declaredFixtures: [],
								reusedWorkerFixtures: [],
								executedBeforeAllHooks,
								workerTestIndex: index,
								workerStepInspectionAvailable: true,
							}),
						),
					},
				],
			});
			Object.assign(result, { workerIndex: 0 });
			reporter.onTestEnd(test, result);
		};

		runOne(t1, 0, [{ title: "hA", location: { file, line: 6, column: 2 } }]);
		runOne(t2, 1, []);
		runOne(t3, 2, []);

		await reporter.onEnd({} as never);

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const byTitle = new Map(
			spans
				.filter((span) => span.name === TEST_SPAN_NAME)
				.map((span) => [String(span.attributes["test.case.title"]), span]),
		);

		expect(byTitle.get("t1")!.attributes).not.toHaveProperty(
			ATTR_WORKER_REUSED_BEFORE_ALL,
		);
		expect(
			byTitle.get("t2")!.attributes[ATTR_WORKER_REUSED_BEFORE_ALL],
		).toEqual(["hA"]);
		expect(
			byTitle.get("t3")!.attributes[ATTR_WORKER_REUSED_BEFORE_ALL],
		).toEqual(["hA"]);
	});

	it("preserves worker fixtures initialized in a skipped no-handoff test and resets overlapping concurrent shard fallback timestamps", async () => {
		const reporter = new PlaywrightOpentelemetryReporter();
		const outputDir = temporaryOutputDir();
		const file = "/tests/skip-and-overlap.spec.ts";
		const fileSuite = makeSuite("file", "skip-and-overlap.spec.ts", {
			location: { file, line: 1 },
			outputDir,
		});
		reporter.onBegin(buildConfig({ outputDir }), {
			allTests: () => [],
		} as never);

		// Test #1: beforeAll initializes `earlyWorker`, then a modifier skips before testTraceContext runs (no handoff)
		const r1 = buildTestResult({
			status: "skipped",
			startTime: new Date("2025-11-06T10:00:00.000Z"),
			duration: 500,
			steps: [
				{
					title: "Before Hooks",
					category: "hook",
					steps: [
						{
							title: "beforeAll hook",
							category: "hook",
							location: { file, line: 3 },
							steps: [
								{
									title: 'Fixture "earlyWorker"',
									category: "fixture",
									location: { file: "/tests/f.ts", line: 1 },
								},
							],
						},
					],
				},
			],
		});
		Object.assign(r1, { workerIndex: 0 });
		reporter.onTestEnd(
			makeTestInSuite(
				"t1",
				"skipped after beforeAll",
				fileSuite,
				10,
				"skipped",
			),
			r1,
		);

		// Test #2 on same worker 0 arrives with its first handoff -> adopts earlyWorker & beforeAll hook!
		const r2 = buildTestResult({
			startTime: new Date("2025-11-06T10:00:01.000Z"),
			duration: 500,
			attachments: [
				retainedTraceAttachment(),
				{
					name: FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
					contentType: "application/json",
					body: Buffer.from(
						JSON.stringify({
							workerId: "w-adopted",
							declaredFixtures: ["page"],
							reusedWorkerFixtures: [],
							executedBeforeAllHooks: [],
							workerTestIndex: 0,
							workerStepInspectionAvailable: true,
						}),
					),
				},
			],
		});
		Object.assign(r2, { workerIndex: 0 });
		reporter.onTestEnd(makeTestInSuite("t2", "second test", fileSuite, 20), r2);

		// Test #3: concurrent shard on workerIndex 0 without handoff (startTime overlaps Test #2!) -> resets!
		const r3 = buildTestResult({
			startTime: new Date("2025-11-06T10:00:01.100Z"),
			duration: 200,
		});
		Object.assign(r3, { workerIndex: 0 });
		reporter.onTestEnd(
			makeTestInSuite("t3", "concurrent shard test", fileSuite, 30),
			r3,
		);

		await reporter.onEnd({} as never);

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const byTitle = new Map(
			spans
				.filter((span) => span.name === TEST_SPAN_NAME)
				.map((span) => [String(span.attributes["test.case.title"]), span]),
		);

		expect(byTitle.get("second test")!.attributes[ATTR_WORKER_TEST_INDEX]).toBe(
			1,
		);
		expect(
			byTitle.get("second test")!.attributes[ATTR_WORKER_REUSED_FIXTURES],
		).toEqual(["earlyWorker"]);
		expect(
			byTitle.get("second test")!.attributes[ATTR_WORKER_REUSED_BEFORE_ALL],
		).toEqual(["beforeAll hook"]);

		expect(
			byTitle.get("concurrent shard test")!.attributes[ATTR_WORKER_TEST_INDEX],
		).toBe(0);
		expect(byTitle.get("concurrent shard test")!.attributes).not.toHaveProperty(
			ATTR_WORKER_REUSED_FIXTURES,
		);
	});

	it("excludes failed worker fixture setup steps from survivingFixtures", () => {
		const analysis = analyzeFixtureSteps([
			{
				title: "Before Hooks",
				category: "hook",
				steps: [
					{
						title: 'Fixture "brokenWorkerSeed"',
						category: "fixture",
						hasError: true,
						location: { file: "/app/fixtures.ts", line: 10, column: 1 },
					},
				],
			},
			{ title: "After Hooks", category: "hook", steps: [] },
		]);

		expect(analysis.survivingFixtures).toEqual([]);
	});

	it("does not let a statically skipped test mark a new describe suite active before its beforeAll runs", async () => {
		const reporter = new PlaywrightOpentelemetryReporter();
		const outputDir = temporaryOutputDir();
		const file = "/tests/skip-first.spec.ts";
		const fileSuite = makeSuite("file", "skip-first.spec.ts", {
			location: { file, line: 1 },
			outputDir,
		});
		const describeA = makeSuite("describe", "Suite A", {
			parent: fileSuite,
			location: { file, line: 5 },
		});
		reporter.onBegin(buildConfig({ outputDir }), {
			allTests: () => [],
		} as never);

		const runHandoff = (
			test: TestCase,
			index: number,
			startMs: number,
			executedBeforeAllHooks: FixtureDependenciesHandoff["executedBeforeAllHooks"],
		) => {
			const result = buildTestResult({
				startTime: new Date(startMs),
				duration: 100,
				attachments: [
					retainedTraceAttachment(),
					{
						name: FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
						contentType: "application/json",
						body: Buffer.from(
							JSON.stringify({
								workerId: "w-skip-first",
								declaredFixtures: [],
								reusedWorkerFixtures: [],
								executedBeforeAllHooks,
								workerTestIndex: index,
								workerStepInspectionAvailable: true,
							}),
						),
					},
				],
			});
			Object.assign(result, { workerIndex: 0 });
			reporter.onTestEnd(test, result);
		};

		// 0: top-level test warms worker
		runHandoff(
			makeTestInSuite("t0", "top", fileSuite, 2),
			0,
			1_700_000_000_000,
			[],
		);

		// 1: statically skipped first test in Suite A (no handoff, no Before Hooks)
		const skippedResult = buildTestResult({
			status: "skipped",
			startTime: new Date(1_700_000_001_000),
			duration: 0,
			steps: [],
			attachments: [],
		});
		Object.assign(skippedResult, { workerIndex: 0 });
		reporter.onTestEnd(
			makeTestInSuite("t1", "skipped in A", describeA, 8, "skipped"),
			skippedResult,
		);

		// 2: first runnable test in Suite A runs Suite A's beforeAll
		runHandoff(
			makeTestInSuite("t2", "first runnable in A", describeA, 12),
			1,
			1_700_000_002_000,
			[{ title: "seed A", location: { file, line: 6, column: 2 } }],
		);

		// 3: second runnable test in Suite A must report reusing "seed A"
		runHandoff(
			makeTestInSuite("t3", "second runnable in A", describeA, 16),
			2,
			1_700_000_003_000,
			[],
		);

		await reporter.onEnd({} as never);

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const byTitle = new Map(
			spans
				.filter((span) => span.name === TEST_SPAN_NAME)
				.map((span) => [String(span.attributes["test.case.title"]), span]),
		);
		expect(
			byTitle.get("second runnable in A")!.attributes[
				ATTR_WORKER_REUSED_BEFORE_ALL
			],
		).toEqual(["seed A"]);
	});
});
