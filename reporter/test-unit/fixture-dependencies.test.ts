import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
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

	it("returns [] for zero-parameter and empty destructuring test functions", () => {
		expect(extractFixtureParameterNames(async () => {})).toEqual([]);
		// oxlint-disable-next-line no-empty-pattern -- Testing Playwright's empty fixture destructuring pattern
		expect(extractFixtureParameterNames(async ({}) => {})).toEqual([]);
		expect(extractFixtureParameterNames(function () {})).toEqual([]);
	});

	it("handles aliases, nested destructuring, defaults, strings, templates, and comments", () => {
		const fn = new Function(
			"return /* lead */ async /* mid */ ({ " +
				"/* c1 */ ownerPage: myPage, " +
				"// line comment\n" +
				'myOption = "a, b): c", ' +
				"computedDefault = Math.max(1, 2), " +
				"nested: { id, role = 'admin' } = { id: 1 }, " +
				"tpl = `hello ${String(')')}`, " +
				'"quoted-fixture": qf, ' +
				"'single-quoted': sq, " +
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
			"single-quoted",
			"trailing",
		]);
	});

	it("returns undefined for native, bound, non-destructured, or non-function inputs", () => {
		const bound = (async ({ page }: Record<string, unknown>) => {
			void page;
		}).bind(null);
		expect(extractFixtureParameterNames(bound)).toBeUndefined();
		expect(extractFixtureParameterNames(Math.max)).toBeUndefined();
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
	it("extracts fixture names from modern and legacy Playwright titles", () => {
		expect(extractFixtureNameFromStepTitle('Fixture "seededOrg"')).toBe(
			"seededOrg",
		);
		expect(extractFixtureNameFromStepTitle(`Fixture 'foo "bar"'`)).toBe(
			'foo "bar"',
		);
		expect(extractFixtureNameFromStepTitle("fixture: account")).toBe("account");
		expect(extractFixtureNameFromStepTitle("Before Hooks")).toBeUndefined();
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
				declaredFixtures: ["ownerPage", "ownerPage", "myOption"],
				reusedWorkerFixtures: ["seededOrg", "seededOrg"],
				reusedBeforeAllHooks: ["seed workspace"],
				workerTestIndex: 2,
				workerStepInspectionAvailable: true,
			}),
		);
		expect(parsed).toEqual({
			declaredFixtures: ["ownerPage", "myOption"],
			reusedWorkerFixtures: ["seededOrg"],
			reusedBeforeAllHooks: ["seed workspace"],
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
					reusedWorkerFixtures: ["ok"],
					reusedBeforeAllHooks: [],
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

	it("tracks worker-scoped fixtures, boxed user fixtures, beforeAll hooks, and filters internals across tests", () => {
		const beforeHooks1 = {
			title: "Before Hooks",
			category: "hook",
			steps: [
				{
					title: "seed workspace",
					category: "hook",
					endWallTime: 1050,
					steps: [
						{
							title: 'Fixture "seededOrg"',
							category: "fixture",
							stack: [{ file: "/app/fixtures.ts", line: 10, column: 1 }],
						},
						// A test-scoped fixture set up and torn down inside beforeAll (even count)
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
			] as unknown[],
		};
		const afterHooks1 = {
			title: "After Hooks",
			category: "hook",
			steps: [] as unknown[],
		};
		const steps1: unknown[] = [beforeHooks1];

		const testInfo1 = {
			file: "/app/tests/a.spec.ts",
			titlePath: ["a.spec.ts", "Suite A", "test 1"],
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
			status: "passed" as const,
			expectedStatus: "passed" as const,
			_steps: steps1,
		};

		const session1 = beginFixtureDependencyTracking(testInfo1);

		// Simulate remaining fixtures running in Before Hooks during use()
		beforeHooks1.steps.push(
			// Internal playwright-opentelemetry fixture (must be ignored)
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
			// Playwright internal boxed worker fixture (group === "internal", must be ignored)
			{
				title: 'Fixture "_browserOptions"',
				category: "fixture",
				group: "internal",
			},
			// Built-in browser (worker-scoped) + our internal wrapper override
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
			// User worker-scoped fixture
			{
				title: 'Fixture "ownerAuth"',
				category: "fixture",
				stack: [{ file: "/app/fixtures.ts", line: 25, column: 1 }],
			},
			// User boxed worker-scoped fixture (group === "configuration", must be kept)
			{
				title: 'Fixture "boxedWorkerSeed"',
				category: "fixture",
				group: "configuration",
				stack: [{ file: "/app/fixtures.ts", line: 35, column: 1 }],
			},
			// User test-scoped fixture (will tear down in After Hooks)
			{
				title: 'Fixture "ownerPage"',
				category: "fixture",
				stack: [{ file: "/app/fixtures.ts", line: 45, column: 1 }],
			},
			// User auto test-scoped fixture that tears down AFTER finishFixtureDependencyTracking
			{
				title: 'Fixture "earlyAutoTest"',
				category: "fixture",
				stack: [{ file: "/app/fixtures.ts", line: 5, column: 1 }],
			},
		);
		// Test-scoped ownerPage already tore down during After Hooks
		afterHooks1.steps.push({
			title: 'Fixture "ownerPage"',
			category: "fixture",
			stack: [{ file: "/app/fixtures.ts", line: 45, column: 1 }],
		});
		steps1.push(afterHooks1);

		const handoff1 = finishFixtureDependencyTracking(session1, testInfo1);
		expect(handoff1).toEqual({
			declaredFixtures: ["ownerPage", "myOption", "boxedWorkerSeed"],
			reusedWorkerFixtures: [],
			reusedBeforeAllHooks: [],
			workerTestIndex: 0,
			workerStepInspectionAvailable: true,
		});

		// Simulate earlyAutoTest tearing down AFTER testTraceContext finished
		afterHooks1.steps.push({
			title: 'Fixture "earlyAutoTest"',
			category: "fixture",
			stack: [{ file: "/app/fixtures.ts", line: 5, column: 1 }],
		});

		// Test #2 in the SAME suite of the SAME worker
		const steps2: unknown[] = [
			{
				title: "Before Hooks",
				category: "hook",
				steps: [
					{
						title: 'Fixture "ownerPage"',
						category: "fixture",
						stack: [{ file: "/app/fixtures.ts", line: 45, column: 1 }],
					},
					{
						title: 'Fixture "billingFixture"',
						category: "fixture",
						stack: [{ file: "/app/fixtures.ts", line: 60, column: 1 }],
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
		];
		const testInfo2 = {
			file: "/app/tests/a.spec.ts",
			titlePath: ["a.spec.ts", "Suite A", "test 2"],
			fn: async ({ ownerPage, billingFixture }: Record<string, unknown>) => {
				void ownerPage;
				void billingFixture;
			},
			status: "passed" as const,
			expectedStatus: "passed" as const,
			_steps: steps2,
		};

		const session2 = beginFixtureDependencyTracking(testInfo2);
		const handoff2 = finishFixtureDependencyTracking(session2, testInfo2);
		expect(handoff2).toEqual({
			declaredFixtures: ["ownerPage", "billingFixture"],
			reusedWorkerFixtures: [
				"seededOrg",
				"browser",
				"ownerAuth",
				"boxedWorkerSeed",
			],
			reusedBeforeAllHooks: ["seed workspace"],
			workerTestIndex: 1,
			workerStepInspectionAvailable: true,
		});

		// Test #3 in a DIFFERENT describe of the same file -> beforeAll pruned,
		// worker fixtures (including billingFixture from Test #2) still reused!
		const testInfo3 = {
			file: "/app/tests/a.spec.ts",
			titlePath: ["a.spec.ts", "Suite B", "test 3"],
			fn: async ({ ownerPage }: Record<string, unknown>) => {
				void ownerPage;
			},
			status: "passed" as const,
			expectedStatus: "passed" as const,
			_steps: [{ title: "Before Hooks", category: "hook", steps: [] }],
		};
		const session3 = beginFixtureDependencyTracking(testInfo3);
		const handoff3 = finishFixtureDependencyTracking(session3, testInfo3);
		expect(handoff3).toEqual({
			declaredFixtures: ["ownerPage"],
			reusedWorkerFixtures: [
				"seededOrg",
				"browser",
				"ownerAuth",
				"boxedWorkerSeed",
				"billingFixture",
			],
			reusedBeforeAllHooks: [],
			workerTestIndex: 2,
			workerStepInspectionAvailable: true,
		});
	});

	it("clears tracked worker state after Worker Cleanup or test failure", () => {
		const steps1: unknown[] = [
			{
				title: "Before Hooks",
				category: "hook",
				steps: [
					{
						title: "beforeAll hook",
						category: "hook",
						endWallTime: 1000,
						steps: [],
					},
					{
						title: 'Fixture "seededOrg"',
						category: "fixture",
						stack: [{ file: "/app/fixtures.ts", line: 10, column: 1 }],
					},
				],
			},
			{ title: "After Hooks", category: "hook", steps: [] },
			{ title: "Worker Cleanup", category: "hook", steps: [] },
		];
		const testInfo1 = {
			file: "/app/tests/a.spec.ts",
			titlePath: ["a.spec.ts", "failing test"],
			fn: async ({ seededOrg }: Record<string, unknown>) => {
				void seededOrg;
			},
			status: "failed" as const,
			expectedStatus: "passed" as const,
			_steps: steps1,
		};
		const s1 = beginFixtureDependencyTracking(testInfo1);
		finishFixtureDependencyTracking(s1, testInfo1);

		const testInfo2 = {
			file: "/app/tests/a.spec.ts",
			titlePath: ["a.spec.ts", "next test"],
			fn: async ({ seededOrg }: Record<string, unknown>) => {
				void seededOrg;
			},
			status: "passed" as const,
			expectedStatus: "passed" as const,
			_steps: [{ title: "Before Hooks", category: "hook", steps: [] }],
		};
		const s2 = beginFixtureDependencyTracking(testInfo2);
		const handoff2 = finishFixtureDependencyTracking(s2, testInfo2);
		expect(handoff2.reusedWorkerFixtures).toEqual([]);
		expect(handoff2.reusedBeforeAllHooks).toEqual([]);
	});

	it("degrades gracefully when testInfo._steps is unavailable", () => {
		const testInfo = {
			file: "/app/tests/a.spec.ts",
			titlePath: ["a.spec.ts", "test 1"],
			fn: async ({ ownerPage, testTraceContext }: Record<string, unknown>) => {
				void ownerPage;
				void testTraceContext;
			},
		};
		const session = beginFixtureDependencyTracking(testInfo);
		const handoff = finishFixtureDependencyTracking(session, testInfo);
		expect(handoff).toEqual({
			declaredFixtures: ["ownerPage"],
			reusedWorkerFixtures: [],
			reusedBeforeAllHooks: [],
			workerTestIndex: 0,
			workerStepInspectionAvailable: false,
		});
	});

	it("writes handoff files and supports attachFixtureData while respecting trace retention", async () => {
		const outputDir = temporaryOutputDir();
		const handoff: FixtureDependenciesHandoff = {
			declaredFixtures: ["ownerPage"],
			reusedWorkerFixtures: ["seededOrg"],
			reusedBeforeAllHooks: ["seed workspace"],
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

		// File handoff mode
		const fileConfig = resolvePlaywrightOpentelemetryConfig({
			storeTraceZip: true,
		});
		await handOffFixtureDependencies(handoff, fileConfig, {
			trace: "on",
			testInfo,
		});
		const filePath = path.join(
			fixtureHandoffDir(outputDir, "test-1", 0),
			FIXTURE_DEPENDENCIES_HANDOFF_FILE,
		);
		expect(JSON.parse(await fs.readFile(filePath, "utf-8"))).toEqual(handoff);
		expect(attach).not.toHaveBeenCalled();

		// attachFixtureData mode (merge-reports)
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

		// Non-retained test (passed under retain-on-failure) skips handoff
		attach.mockClear();
		const retainOnFailureConfig = resolvePlaywrightOpentelemetryConfig({
			storeTraceZip: true,
			attachFixtureData: true,
			trace: "retain-on-failure",
		});
		await handOffFixtureDependencies(handoff, retainOnFailureConfig, {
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
				declaredFixtures: ["ownerPage", "myOption", "boxedHelper"],
				reusedWorkerFixtures: ["seededOrg", "ownerAuth"],
				reusedBeforeAllHooks: ["seed workspace"],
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
				[ATTR_WORKER_REUSED_BEFORE_ALL]: ["seed workspace"],
				[ATTR_WORKER_TEST_INDEX]: 1,
			}),
		);
		expect(existsSync(fixtureHandoffRoot(outputDir))).toBe(false);
	});

	it("emits fixture dependency attributes from attachFixtureData attachments and omits empty reused arrays", async () => {
		await runReporterTest({
			test: { title: "cold worker attached test" },
			result: {
				attachments: [
					retainedTraceAttachment(),
					{
						name: FIXTURE_DEPENDENCIES_ATTACHMENT_NAME,
						contentType: "application/json",
						body: Buffer.from(
							JSON.stringify({
								declaredFixtures: ["ownerPage"],
								reusedWorkerFixtures: [],
								reusedBeforeAllHooks: [],
								workerTestIndex: 0,
								workerStepInspectionAvailable: true,
							}),
						),
					},
				],
			},
		});

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const testSpan = spans.find((span) => span.name === TEST_SPAN_NAME)!;
		expect(testSpan.attributes[ATTR_TEST_FIXTURES]).toEqual(["ownerPage"]);
		expect(testSpan.attributes[ATTR_WORKER_TEST_INDEX]).toBe(0);
		expect(testSpan.attributes).not.toHaveProperty(ATTR_WORKER_REUSED_FIXTURES);
		expect(testSpan.attributes).not.toHaveProperty(
			ATTR_WORKER_REUSED_BEFORE_ALL,
		);
	});

	it("warns and gracefully degrades when fixture-dependencies handoff is malformed", async () => {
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
									title: 'Fixture "fallbackFixture"',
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
			expect(testSpan.attributes[ATTR_TEST_FIXTURES]).toEqual([
				"fallbackFixture",
			]);
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("falls back to reporter-side step tracking across tests in the same worker when fixture handoff is absent", async () => {
		const reporter = new PlaywrightOpentelemetryReporter();
		const outputDir = temporaryOutputDir();
		const otelConfig = {
			otlpEndpoint: { url: "http://localhost:4317/v1/traces" },
			debug: false,
		};
		reporter.onBegin(buildConfig({ outputDir }), {
			allTests: () => [],
		} as never);

		// Test #1 on worker 0: runs beforeAll hook + worker fixture seededOrg + test fixture ownerPage
		const test1 = buildTestCase(
			{
				id: "t1",
				title: "first",
				titlePath: ["", "chromium", "a.spec.ts", "Suite", "first"],
				location: { file: "/tests/a.spec.ts", line: 10 },
			},
			outputDir,
			otelConfig,
		);
		const result1 = buildTestResult({
			steps: [
				{
					title: "Before Hooks",
					category: "hook",
					steps: [
						{ title: "beforeAll hook", category: "hook" },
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
		reporter.onTestEnd(test1, result1);

		// Test #2 on worker 0 in same suite: reuses seededOrg & beforeAll hook
		const test2 = buildTestCase(
			{
				id: "t2",
				title: "second",
				titlePath: ["", "chromium", "a.spec.ts", "Suite", "second"],
				location: { file: "/tests/a.spec.ts", line: 20 },
			},
			outputDir,
			otelConfig,
		);
		const result2 = buildTestResult({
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
		reporter.onTestEnd(test2, result2);

		await reporter.onEnd({} as never);

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const testSpans = spans.filter((span) => span.name === TEST_SPAN_NAME);
		expect(testSpans).toHaveLength(2);

		// Test #1
		expect(testSpans[0].attributes[ATTR_TEST_FIXTURES]).toEqual([
			"seededOrg",
			"ownerPage",
		]);
		expect(testSpans[0].attributes[ATTR_WORKER_TEST_INDEX]).toBe(0);
		expect(testSpans[0].attributes).not.toHaveProperty(
			ATTR_WORKER_REUSED_FIXTURES,
		);
		expect(testSpans[0].attributes).not.toHaveProperty(
			ATTR_WORKER_REUSED_BEFORE_ALL,
		);

		// Test #2
		expect(testSpans[1].attributes[ATTR_TEST_FIXTURES]).toEqual(["ownerPage"]);
		expect(testSpans[1].attributes[ATTR_WORKER_TEST_INDEX]).toBe(1);
		expect(testSpans[1].attributes[ATTR_WORKER_REUSED_FIXTURES]).toEqual([
			"seededOrg",
		]);
		expect(testSpans[1].attributes[ATTR_WORKER_REUSED_BEFORE_ALL]).toEqual([
			"beforeAll hook",
		]);
	});
});
