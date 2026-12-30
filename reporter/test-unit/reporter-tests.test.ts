import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	ATTR_CODE_FILE_PATH,
	ATTR_CODE_LINE_NUMBER,
	ATTR_TEST_CASE_NAME,
	ATTR_TEST_CASE_RESULT_STATUS,
	ATTR_TEST_CASE_TITLE,
} from "../src/reporter/otel-attributes";
import {
	ATTR_PROJECT_DEPENDENCIES,
	ATTR_PROJECT_NAME,
	ATTR_TEST_ANNOTATIONS,
	ATTR_TEST_TAGS,
	TEST_SPAN_NAME,
	TEST_STEP_SPAN_NAME,
} from "../src/reporter/reporter-attributes";
import { buildOtlpRequest, type Span } from "../src/shared/otel";
import {
	buildConfig,
	buildTestCase,
	buildTestResult,
	DEFAULT_VERSION,
	PlaywrightOpentelemetryReporter,
	runReporterTest,
	type FullResult,
	type Suite,
	type TestResult,
} from "./reporter-harness";

// Mock the sender module
vi.mock("../src/reporter/sender", () => ({
	sendSpans: vi.fn(),
}));

// Import the mocked function
import { sendSpans } from "../src/reporter/sender";

describe("PlaywrightOpentelemetryReporter - Tests", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("sends a span for a test that ran", async () => {
		await runReporterTest({
			test: {
				title: "example test",
				location: {
					file: "/Users/test/project/test-e2e/example.spec.ts",
					line: 3,
				},
			},
			result: { duration: 1500 },
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
					startTime: new Date("2025-11-06T10:00:00.000Z"),
					endTime: new Date("2025-11-06T10:00:01.500Z"),
					attributes: expect.objectContaining({
						[ATTR_TEST_CASE_NAME]: "example test",
						[ATTR_TEST_CASE_TITLE]: "example test",
						[ATTR_TEST_CASE_RESULT_STATUS]: "pass",
						"playwright.test.status": "passed",
						"playwright.test.describes": [],
						[ATTR_CODE_FILE_PATH]: "example.spec.ts",
						[ATTR_CODE_LINE_NUMBER]: 3,
					}),
					traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
					spanId: expect.stringMatching(/^[0-9a-f]{16}$/),
				}),
			]),
			expect.objectContaining({
				tracesEndpoint: "http://localhost:4317/v1/traces",
				playwrightVersion: DEFAULT_VERSION,
				debug: true,
			}),
		);
	});

	it("exports test and step spans when the fixture trace context is missing", async () => {
		const { testResult } = await runReporterTest({
			includeTraceContextAttachment: false,
			test: {
				title: "reporter only test",
				titlePath: ["", "chromium", "test.spec.ts", "reporter only test"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				steps: [
					{
						title: "Step without fixture",
						category: "test.step",
						duration: 250,
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		const testSpan = spans.find(
			(span: { name: string }) => span.name === TEST_SPAN_NAME,
		);
		const stepSpan = spans.find(
			(span: { name: string }) => span.name === TEST_STEP_SPAN_NAME,
		);
		expect(testSpan).toEqual(
			expect.objectContaining({
				traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
				spanId: expect.stringMatching(/^[0-9a-f]{16}$/),
			}),
		);
		expect(stepSpan).toEqual(
			expect.objectContaining({
				traceId: testSpan.traceId,
				parentSpanId: testSpan.spanId,
			}),
		);

		const traceIdAnnotation = testResult.annotations.find(
			(annotation) => annotation.type === "playwrightOpentelemetryTraceId",
		);
		expect(traceIdAnnotation?.description).toBe(testSpan.traceId);
	});

	it("keeps invalid fixture trace context attachments as errors", async () => {
		await expect(
			runReporterTest({
				includeTraceContextAttachment: false,
				test: {
					title: "invalid trace context",
					titlePath: ["", "chromium", "test.spec.ts", "invalid trace context"],
				},
				result: {
					attachments: [
						{
							name: "trace",
							contentType: "application/zip",
							path: "/tmp/playwright-trace.zip",
						},
						{
							name: "playwright-opentelemetry-trace-context",
							contentType: "application/json",
							body: Buffer.from(JSON.stringify({ traceId: "abc" })),
						},
					],
				},
			}),
		).rejects.toThrow(
			/Invalid playwright-opentelemetry-trace-context for test .* expected \{ traceId, rootSpanId \}/,
		);
		expect(sendSpans).not.toHaveBeenCalled();
	});

	it("handles test without location information", async () => {
		await runReporterTest({
			test: {
				title: "test without location",
				titlePath: ["", "chromium", "test.spec.ts", "test without location"],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
					attributes: expect.not.objectContaining({
						[ATTR_CODE_FILE_PATH]: expect.anything(),
						[ATTR_CODE_LINE_NUMBER]: expect.anything(),
					}),
				}),
			]),
			expect.objectContaining({
				tracesEndpoint: "http://localhost:4317/v1/traces",
				playwrightVersion: DEFAULT_VERSION,
				debug: true,
			}),
		);
	});

	it("calculates relative path correctly for nested directories", async () => {
		await runReporterTest({
			test: {
				title: "nested test",
				titlePath: ["", "chromium", "nested.spec.ts", "nested test"],
				location: {
					file: "/Users/test/project/test-e2e/sub/dir/nested.spec.ts",
					line: 10,
				},
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_CASE_NAME]: "nested test",
						[ATTR_TEST_CASE_RESULT_STATUS]: "pass",
						[ATTR_CODE_FILE_PATH]: "sub/dir/nested.spec.ts",
						[ATTR_CODE_LINE_NUMBER]: 10,
					}),
				}),
			]),
			expect.objectContaining({
				tracesEndpoint: "http://localhost:4317/v1/traces",
				playwrightVersion: DEFAULT_VERSION,
				debug: true,
			}),
		);
	});

	it("includes describe blocks in test case name", async () => {
		await runReporterTest({
			test: {
				title: "get started link",
				titlePath: [
					"",
					"chromium",
					"example.spec.ts",
					"described tests",
					"get started link",
				],
				location: {
					file: "/Users/test/project/test-e2e/example.spec.ts",
					line: 11,
				},
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_CASE_NAME]: "described tests > get started link",
						[ATTR_TEST_CASE_RESULT_STATUS]: "pass",
						"playwright.test.describes": ["described tests"],
						[ATTR_CODE_FILE_PATH]: "example.spec.ts",
						[ATTR_CODE_LINE_NUMBER]: 11,
					}),
				}),
			]),
			expect.objectContaining({
				tracesEndpoint: "http://localhost:4317/v1/traces",
				playwrightVersion: DEFAULT_VERSION,
				debug: true,
			}),
		);
	});

	it("handles nested describe blocks in test case name", async () => {
		await runReporterTest({
			test: {
				title: "should work correctly",
				titlePath: [
					"",
					"chromium",
					"feature.spec.ts",
					"Feature A",
					"Scenario 1",
					"Case B",
					"should work correctly",
				],
				location: {
					file: "/Users/test/project/test-e2e/feature.spec.ts",
					line: 20,
				},
			},
			result: { duration: 2000 },
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_CASE_NAME]:
							"Feature A > Scenario 1 > Case B > should work correctly",
						[ATTR_TEST_CASE_RESULT_STATUS]: "pass",
						"playwright.test.describes": ["Feature A", "Scenario 1", "Case B"],
						[ATTR_CODE_FILE_PATH]: "feature.spec.ts",
						[ATTR_CODE_LINE_NUMBER]: 20,
					}),
				}),
			]),
			expect.objectContaining({
				tracesEndpoint: "http://localhost:4317/v1/traces",
				playwrightVersion: DEFAULT_VERSION,
				debug: true,
			}),
		);
	});

	it("handles failed test status when expected to pass", async () => {
		await runReporterTest({
			test: {
				title: "failing test",
				titlePath: ["", "chromium", "test.spec.ts", "failing test"],
				expectedStatus: "passed",
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: { status: "failed" },
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_CASE_NAME]: "failing test",
						[ATTR_TEST_CASE_RESULT_STATUS]: "fail",
						"playwright.test.status": "failed",
						[ATTR_CODE_FILE_PATH]: "test.spec.ts",
						[ATTR_CODE_LINE_NUMBER]: 5,
					}),
					status: { code: 2 }, // ERROR - status doesn't match expected
				}),
			]),
			expect.objectContaining({
				tracesEndpoint: "http://localhost:4317/v1/traces",
				playwrightVersion: DEFAULT_VERSION,
				debug: true,
			}),
		);
	});

	it("handles expected failure correctly", async () => {
		await runReporterTest({
			test: {
				title: "expected to fail",
				titlePath: ["", "chromium", "test.spec.ts", "expected to fail"],
				expectedStatus: "failed",
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 10,
				},
			},
			result: { status: "failed" },
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_CASE_NAME]: "expected to fail",
						[ATTR_TEST_CASE_RESULT_STATUS]: "fail",
						"playwright.test.status": "failed",
						[ATTR_CODE_FILE_PATH]: "test.spec.ts",
						[ATTR_CODE_LINE_NUMBER]: 10,
					}),
				}),
			]),
			expect.objectContaining({
				tracesEndpoint: "http://localhost:4317/v1/traces",
				playwrightVersion: DEFAULT_VERSION,
				debug: true,
			}),
		);
	});

	it("annotates trace ID on test result for downstream reporters", async () => {
		const { testResult } = await runReporterTest({
			test: {
				title: "test with trace attachment",
				titlePath: [
					"",
					"chromium",
					"test.spec.ts",
					"test with trace attachment",
				],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
		});

		const traceId = testResult.annotations.find(
			(annotation) => annotation.type === "playwrightOpentelemetryTraceId",
		)?.description;
		expect(traceId).toMatch(/^[0-9a-f]{32}$/);

		expect(testResult.annotations).toContainEqual({
			type: "playwrightOpentelemetryTraceId",
			description: traceId,
		});
	});

	it("makes trace ID annotation synchronously available to later reporters", async () => {
		let downstreamTraceId: string | undefined;
		const downstreamReporter = {
			onTestEnd: (
				_test: unknown,
				result: { annotations: TestResult["annotations"] },
			) => {
				downstreamTraceId = result.annotations.find(
					(annotation) => annotation.type === "playwrightOpentelemetryTraceId",
				)?.description;
			},
		};

		await runReporterTest({
			test: {
				title: "downstream reporter trace metadata",
			},
			afterOtelOnTestEnd(test, result) {
				downstreamReporter.onTestEnd(test, result);
			},
		});

		expect(downstreamTraceId).toMatch(/^[0-9a-f]{32}$/);
	});
});

describe("PlaywrightOpentelemetryReporter - Span Timing Encapsulation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("expands test span start time to encompass beforeEach hook that starts earlier", async () => {
		// Simulate a beforeEach hook that runs before the test body starts
		// Test reported start: 10:00:00.100
		// beforeEach hook starts: 10:00:00.000 (100ms earlier)
		await runReporterTest({
			test: {
				title: "test with beforeEach",
				titlePath: ["", "chromium", "test.spec.ts", "test with beforeEach"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				startTime: new Date("2025-11-06T10:00:00.100Z"),
				duration: 500, // ends at 10:00:00.600
				steps: [
					{
						title: "beforeEach hook",
						category: "hook",
						startTime: new Date("2025-11-06T10:00:00.000Z"), // starts 100ms before test
						duration: 80, // ends at 10:00:00.080
					},
					{
						title: "Test body step",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.150Z"),
						duration: 200,
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		const testSpan = spans.find(
			(s: { name: string }) => s.name === TEST_SPAN_NAME,
		);

		// Test span should start when the beforeEach hook started
		expect(testSpan.startTime).toEqual(new Date("2025-11-06T10:00:00.000Z"));
		// Test span should end at the reported end time (no later steps)
		expect(testSpan.endTime).toEqual(new Date("2025-11-06T10:00:00.600Z"));
	});

	it("expands test span end time to encompass afterEach hook that ends later", async () => {
		// Simulate an afterEach hook that runs after the test body ends
		// Test reported end: 10:00:00.600 (start + duration)
		// afterEach hook ends: 10:00:00.800 (200ms later)
		await runReporterTest({
			test: {
				title: "test with afterEach",
				titlePath: ["", "chromium", "test.spec.ts", "test with afterEach"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				startTime: new Date("2025-11-06T10:00:00.100Z"),
				duration: 500, // ends at 10:00:00.600
				steps: [
					{
						title: "Test body step",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.150Z"),
						duration: 200,
					},
					{
						title: "afterEach hook",
						category: "hook",
						startTime: new Date("2025-11-06T10:00:00.600Z"), // starts when test body ends
						duration: 200, // ends at 10:00:00.800
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		const testSpan = spans.find(
			(s: { name: string }) => s.name === TEST_SPAN_NAME,
		);

		// Test span should start at reported start time
		expect(testSpan.startTime).toEqual(new Date("2025-11-06T10:00:00.100Z"));
		// Test span should end when the afterEach hook ends
		expect(testSpan.endTime).toEqual(new Date("2025-11-06T10:00:00.800Z"));
	});

	it("expands test span to encompass both beforeEach and afterEach hooks", async () => {
		// Full scenario: beforeEach starts before test, afterEach ends after test
		await runReporterTest({
			test: {
				title: "test with both hooks",
				titlePath: ["", "chromium", "test.spec.ts", "test with both hooks"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				startTime: new Date("2025-11-06T10:00:00.200Z"),
				duration: 400, // ends at 10:00:00.600
				steps: [
					{
						title: "beforeEach hook",
						category: "hook",
						startTime: new Date("2025-11-06T10:00:00.000Z"), // 200ms before test
						duration: 150, // ends at 10:00:00.150
					},
					{
						title: "Test body step",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.250Z"),
						duration: 300,
					},
					{
						title: "afterEach hook",
						category: "hook",
						startTime: new Date("2025-11-06T10:00:00.600Z"),
						duration: 300, // ends at 10:00:00.900
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		const testSpan = spans.find(
			(s: { name: string }) => s.name === TEST_SPAN_NAME,
		);

		// Test span should encompass the full lifecycle
		expect(testSpan.startTime).toEqual(new Date("2025-11-06T10:00:00.000Z"));
		expect(testSpan.endTime).toEqual(new Date("2025-11-06T10:00:00.900Z"));
	});

	it("expands test span for fixture setup that starts before test", async () => {
		// Fixtures can also run before the test body
		await runReporterTest({
			test: {
				title: "test with fixture",
				titlePath: ["", "chromium", "test.spec.ts", "test with fixture"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				startTime: new Date("2025-11-06T10:00:00.300Z"),
				duration: 400,
				steps: [
					{
						title: "fixture: page",
						category: "fixture",
						startTime: new Date("2025-11-06T10:00:00.050Z"), // fixture setup before test
						duration: 200,
						location: {
							file: "/Users/test/project/node_modules/@playwright/test/index.js",
							line: 100,
						},
					},
					{
						title: "Test step",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.350Z"),
						duration: 200,
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		const testSpan = spans.find(
			(s: { name: string }) => s.name === TEST_SPAN_NAME,
		);

		// Test span should start when fixture setup started
		expect(testSpan.startTime).toEqual(new Date("2025-11-06T10:00:00.050Z"));
	});

	it("expands test span for nested steps that extend beyond parent timing", async () => {
		// Nested steps can sometimes have timing that extends beyond their parent
		await runReporterTest({
			test: {
				title: "test with nested steps",
				titlePath: ["", "chromium", "test.spec.ts", "test with nested steps"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				startTime: new Date("2025-11-06T10:00:00.100Z"),
				duration: 400, // ends at 10:00:00.500
				steps: [
					{
						title: "Parent step",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.150Z"),
						duration: 200,
						steps: [
							{
								title: "Nested async step",
								category: "test.step",
								startTime: new Date("2025-11-06T10:00:00.200Z"),
								duration: 500, // ends at 10:00:00.700 - beyond test end
							},
						],
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		const testSpan = spans.find(
			(s: { name: string }) => s.name === TEST_SPAN_NAME,
		);

		// Test span should end when the nested step ends
		expect(testSpan.endTime).toEqual(new Date("2025-11-06T10:00:00.700Z"));
	});

	it("keeps original timing when all steps are within test bounds", async () => {
		// When all steps fit within the test timing, don't expand
		await runReporterTest({
			test: {
				title: "test with contained steps",
				titlePath: [
					"",
					"chromium",
					"test.spec.ts",
					"test with contained steps",
				],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				startTime: new Date("2025-11-06T10:00:00.000Z"),
				duration: 1000, // ends at 10:00:01.000
				steps: [
					{
						title: "Step 1",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.100Z"),
						duration: 200,
					},
					{
						title: "Step 2",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.400Z"),
						duration: 300,
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		const testSpan = spans.find(
			(s: { name: string }) => s.name === TEST_SPAN_NAME,
		);

		// Test span should keep original timing
		expect(testSpan.startTime).toEqual(new Date("2025-11-06T10:00:00.000Z"));
		expect(testSpan.endTime).toEqual(new Date("2025-11-06T10:00:01.000Z"));
	});

	it("uses original timing when there are no steps", async () => {
		await runReporterTest({
			test: {
				title: "test without steps",
				titlePath: ["", "chromium", "test.spec.ts", "test without steps"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				startTime: new Date("2025-11-06T10:00:00.000Z"),
				duration: 500,
				steps: [],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		const testSpan = spans.find(
			(s: { name: string }) => s.name === TEST_SPAN_NAME,
		);

		// Test span should use original timing
		expect(testSpan.startTime).toEqual(new Date("2025-11-06T10:00:00.000Z"));
		expect(testSpan.endTime).toEqual(new Date("2025-11-06T10:00:00.500Z"));
	});
});

describe("PlaywrightOpentelemetryReporter - Project, Tag, and Annotation Metadata", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	function getRootTestSpan(): Span {
		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const testSpan = spans.find((span) => span.name === TEST_SPAN_NAME);
		expect(testSpan).toBeDefined();
		return testSpan!;
	}

	it("emits project name, project dependencies, deduplicated tags, and formatted user annotations", async () => {
		const { testResult } = await runReporterTest({
			test: {
				title: "checkout flow",
				projectName: "chromium",
				projectDependencies: ["setup", "auth", "setup"],
				tags: ["@billing", "@smoke", "@billing", ""],
				annotations: [
					{ type: "epic", description: "checkout" },
					{ type: "slow" },
				],
			},
			result: {
				annotations: [
					{ type: "epic", description: "checkout" },
					{ type: "issue", description: "https://example.com/issues/123" },
					{ type: "flaky", description: "" },
					{
						type: "playwrightOpentelemetryTraceId",
						description: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					},
					{
						type: "endformTestAttemptOtelTraceURL",
						description: "https://endform.dev/trace/123",
					},
				],
			},
		});

		const testSpan = getRootTestSpan();
		expect(testSpan.attributes[ATTR_PROJECT_NAME]).toBe("chromium");
		expect(testSpan.attributes[ATTR_PROJECT_DEPENDENCIES]).toEqual([
			"setup",
			"auth",
		]);
		expect(testSpan.attributes[ATTR_TEST_TAGS]).toEqual(["@billing", "@smoke"]);
		expect(testSpan.attributes[ATTR_TEST_ANNOTATIONS]).toEqual([
			"epic: checkout",
			"slow",
			"issue: https://example.com/issues/123",
			"flaky",
		]);

		// Downstream reporters still receive the trace ID annotation on result.annotations.
		expect(testResult.annotations).toContainEqual({
			type: "playwrightOpentelemetryTraceId",
			description: testSpan.traceId,
		});

		// Verify OTLP serialization uses valid stringValue / arrayValue types.
		const otlp = buildOtlpRequest([testSpan], DEFAULT_VERSION);
		const otlpAttributes =
			otlp.resourceSpans[0].scopeSpans[0].spans[0].attributes;
		expect(otlpAttributes).toEqual(
			expect.arrayContaining([
				{ key: ATTR_PROJECT_NAME, value: { stringValue: "chromium" } },
				{
					key: ATTR_PROJECT_DEPENDENCIES,
					value: {
						arrayValue: {
							values: [{ stringValue: "setup" }, { stringValue: "auth" }],
						},
					},
				},
				{
					key: ATTR_TEST_TAGS,
					value: {
						arrayValue: {
							values: [{ stringValue: "@billing" }, { stringValue: "@smoke" }],
						},
					},
				},
				{
					key: ATTR_TEST_ANNOTATIONS,
					value: {
						arrayValue: {
							values: [
								{ stringValue: "epic: checkout" },
								{ stringValue: "slow" },
								{ stringValue: "issue: https://example.com/issues/123" },
								{ stringValue: "flaky" },
							],
						},
					},
				},
			]),
		);
	});

	it("resolves project dependencies from FullConfig.projects captured in onBegin when missing on test.parent.project()", async () => {
		await runReporterTest({
			config: {
				projects: [
					{ name: "setup", dependencies: [] },
					{ name: "chromium", dependencies: ["setup"] },
					// Sharded merge-reports can contain multiple project entries with the same name.
					{ name: "chromium", dependencies: ["setup", "seed-db"] },
				],
			},
			test: {
				title: "uses config project dependencies",
				projectName: "chromium",
			},
		});

		const testSpan = getRootTestSpan();
		expect(testSpan.attributes[ATTR_PROJECT_NAME]).toBe("chromium");
		expect(testSpan.attributes[ATTR_PROJECT_DEPENDENCIES]).toEqual([
			"setup",
			"seed-db",
		]);
	});

	it("prefers direct test.parent.project().dependencies over FullConfig.projects when present (including explicit empty)", async () => {
		await runReporterTest({
			config: {
				projects: [{ name: "chromium", dependencies: ["from-config"] }],
			},
			test: {
				title: "direct non-empty dependencies take precedence",
				projectName: "chromium",
				projectDependencies: ["from-project"],
			},
		});

		expect(getRootTestSpan().attributes[ATTR_PROJECT_DEPENDENCIES]).toEqual([
			"from-project",
		]);

		vi.clearAllMocks();

		await runReporterTest({
			config: {
				projects: [{ name: "chromium", dependencies: ["from-config"] }],
			},
			test: {
				title:
					"explicit empty direct dependencies are not overridden by config",
				projectName: "chromium",
				projectDependencies: [],
			},
		});

		expect(getRootTestSpan().attributes).not.toHaveProperty(
			ATTR_PROJECT_DEPENDENCIES,
		);
	});

	it("omits project, tag, and annotation attributes when absent, empty, whitespace-only, or only internal", async () => {
		await runReporterTest({
			config: {
				projects: [{ name: "", dependencies: ["setup"] }],
			},
			test: {
				title: "minimal metadata",
				projectName: "",
				projectDependencies: [],
				tags: [],
				annotations: [{ type: "   ", description: "ignored" }],
			},
			result: {
				annotations: [
					{
						type: "endformTestAttemptOtelTraceURL",
						description: "https://endform.dev/trace/only-internal",
					},
				],
			},
		});

		const testSpan = getRootTestSpan();
		expect(testSpan.attributes).not.toHaveProperty(ATTR_PROJECT_NAME);
		expect(testSpan.attributes).not.toHaveProperty(ATTR_PROJECT_DEPENDENCIES);
		expect(testSpan.attributes).not.toHaveProperty(ATTR_TEST_TAGS);
		expect(testSpan.attributes).not.toHaveProperty(ATTR_TEST_ANNOTATIONS);
	});

	it("formats annotations with whitespace-only descriptions as type only", async () => {
		await runReporterTest({
			test: {
				title: "whitespace description",
				projectName: "chromium",
			},
			result: {
				annotations: [{ type: "slow", description: "   " }],
			},
		});

		expect(getRootTestSpan().attributes[ATTR_TEST_ANNOTATIONS]).toEqual([
			"slow",
		]);
	});

	it("handles synthetic minimal TestCase, FullConfig, and TestResult objects safely", async () => {
		const reporter = new PlaywrightOpentelemetryReporter();
		const config = {
			rootDir: "/Users/test/project/test-e2e",
			version: DEFAULT_VERSION,
		} as unknown as ReturnType<typeof buildConfig>;
		const testCase = {
			id: "synthetic-test",
			title: "synthetic test",
			titlePath: () => ["", "", "synthetic.spec.ts", "synthetic test"],
			expectedStatus: "passed",
			parent: {
				project: () => ({
					outputDir: "reporter/test-results/unit-output/synthetic",
					use: {
						playwrightOpentelemetry: {
							otlpEndpoint: { url: "http://localhost:4317/v1/traces" },
						},
					},
				}),
			},
		} as unknown as ReturnType<typeof buildTestCase>;
		const testResult = {
			status: "passed",
			retry: 0,
			startTime: new Date("2025-11-06T10:00:00.000Z"),
			duration: 100,
			steps: [],
			attachments: [
				{
					name: "trace",
					contentType: "application/zip",
					path: "/tmp/playwright-trace.zip",
				},
			],
		} as unknown as TestResult;

		const mockSuite = {} as Suite;
		reporter.onBegin(config, mockSuite);
		reporter.onTestBegin(testCase, testResult);
		reporter.onTestEnd(testCase, testResult);
		await reporter.onEnd({} as FullResult);

		expect(sendSpans).toHaveBeenCalledTimes(1);
		const testSpan = getRootTestSpan();
		expect(testSpan.attributes).not.toHaveProperty(ATTR_PROJECT_NAME);
		expect(testSpan.attributes).not.toHaveProperty(ATTR_PROJECT_DEPENDENCIES);
		expect(testSpan.attributes).not.toHaveProperty(ATTR_TEST_TAGS);
		expect(testSpan.attributes).not.toHaveProperty(ATTR_TEST_ANNOTATIONS);
	});

	it("does not leak previous attempt annotations into a crashed retry in live runs or merge-reports", async () => {
		const reporter = new PlaywrightOpentelemetryReporter();
		const config = buildConfig();
		const testCase = buildTestCase({
			title: "retried test",
			projectName: "chromium",
			annotations: [{ type: "declared", description: "from test definition" }],
		});

		const mockSuite = { allTests: () => [testCase] } as Suite;
		reporter.onBegin(config, mockSuite);

		const attempt0 = buildTestResult({
			status: "failed",
			retry: 0,
			annotations: [
				{ type: "declared", description: "from test definition" },
				{ type: "attempt-only", description: "failed once" },
			],
		});
		// Live Playwright overwrites test.annotations with a shallow copy of attempt 0's annotations.
		testCase.annotations = [...attempt0.annotations];
		reporter.onTestEnd(testCase, attempt0);

		// Retry 1 crashes before reporting worker annotations (result.annotations = []),
		// while test.annotations still holds attempt 0's copy.
		const attempt1 = buildTestResult({
			status: "failed",
			retry: 1,
			annotations: [],
		});
		reporter.onTestEnd(testCase, attempt1);

		// Also simulate merge-reports where test.annotations holds the exact array
		// reference from attempt 0 on a subsequent retry.
		const attempt2 = buildTestResult({
			status: "passed",
			retry: 2,
			annotations: [],
		});
		testCase.annotations = attempt0.annotations;
		reporter.onTestEnd(testCase, attempt2);

		await reporter.onEnd({} as FullResult);

		const [spans] = vi.mocked(sendSpans).mock.calls[0];
		const testSpans = spans.filter((span) => span.name === TEST_SPAN_NAME);
		expect(testSpans).toHaveLength(3);
		expect(testSpans[0].attributes[ATTR_TEST_ANNOTATIONS]).toEqual([
			"declared: from test definition",
			"attempt-only: failed once",
		]);
		expect(testSpans[1].attributes[ATTR_TEST_ANNOTATIONS]).toEqual([
			"declared: from test definition",
		]);
		expect(testSpans[2].attributes[ATTR_TEST_ANNOTATIONS]).toEqual([
			"declared: from test definition",
		]);
	});
});
