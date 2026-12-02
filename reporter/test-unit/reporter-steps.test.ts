import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	ATTR_CODE_COLUMN_NUMBER,
	ATTR_CODE_FILE_PATH,
	ATTR_CODE_LINE_NUMBER,
	ATTR_TEST_CASE_TITLE,
} from "../src/reporter/otel-attributes";
import {
	ATTR_TEST_PHASE,
	ATTR_TEST_STEP_CATEGORY,
	ATTR_TEST_STEP_INDEX,
	ATTR_TEST_STEP_NAME,
	ATTR_TEST_STEP_PARAMS,
	ATTR_TEST_STEP_SUBTITLE,
	ATTR_TEST_STEP_TITLE,
	TEST_SPAN_NAME,
	TEST_STEP_SPAN_NAME,
} from "../src/reporter/reporter-attributes";
import type { Span } from "../src/shared/otel";
import { runReporterTest, type StepDefinition } from "./reporter-harness";

// Mock the sender module
vi.mock("../src/reporter/sender", () => ({
	sendSpans: vi.fn(),
}));

// Import the mocked function
import { sendSpans } from "../src/reporter/sender";

describe("PlaywrightOpentelemetryReporter - Test Steps", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it.each([
		["Before Hooks", "before"],
		["After Hooks", "after"],
		["Worker Cleanup", "after"],
	])("records the phase of %s and its descendants", async (title, phase) => {
		await runReporterTest({
			test: { title: "lifecycle" },
			result: {
				steps: [
					{
						title,
						category: "hook",
						steps: [
							{ title: "user hook", category: "hook" },
							{
								title: "fixture: account",
								category: "fixture",
								steps: [{ title: "nested action", category: "pw:api" }],
							},
							{
								title: "internal fixture",
								category: "fixture",
								location: {
									file: "/project/playwright-opentelemetry/src/fixture/playwright-opentelemetry-fixture.ts",
									line: 1,
								},
								steps: [{ title: "retained child", category: "test.step" }],
							},
						],
					},
					{ title, category: "test.step" },
					{ title: "fixture without a phase", category: "fixture" },
				],
			},
		});
		const spans = vi.mocked(sendSpans).mock.calls[0][0];
		const phasedSpans = spans.filter(
			(span) => span.attributes[ATTR_TEST_PHASE],
		);
		expect(
			phasedSpans.map((span) => span.attributes[ATTR_TEST_STEP_TITLE]),
		).toEqual([
			title,
			"user hook",
			"fixture: account",
			"nested action",
			"retained child",
		]);
		for (const span of phasedSpans) {
			expect(span.attributes[ATTR_TEST_PHASE]).toBe(phase);
		}
		expect(spans).toHaveLength(8);
		for (const span of spans.filter((span) => !phasedSpans.includes(span))) {
			expect(span.attributes).not.toHaveProperty(ATTR_TEST_PHASE);
		}
	});

	it("creates a span for a test with a single step", async () => {
		await runReporterTest({
			test: {
				title: "should login",
				titlePath: ["", "chromium", "auth.spec.ts", "should login"],
				location: {
					file: "/Users/test/project/test-e2e/auth.spec.ts",
					line: 8,
					column: 2,
				},
			},
			result: {
				steps: [
					{
						title: "Login step",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.100Z"),
						duration: 500,
						location: {
							file: "/Users/test/project/test-e2e/auth.spec.ts",
							line: 10,
							column: 14,
						},
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_CASE_TITLE]: "should login",
						[ATTR_CODE_LINE_NUMBER]: 8,
						[ATTR_CODE_COLUMN_NUMBER]: 2,
					}),
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					startTime: new Date("2025-11-06T10:00:00.100Z"),
					endTime: new Date("2025-11-06T10:00:00.600Z"),
					attributes: expect.objectContaining({
						[ATTR_CODE_FILE_PATH]: "auth.spec.ts",
						[ATTR_CODE_LINE_NUMBER]: 10,
						[ATTR_CODE_COLUMN_NUMBER]: 14,
						[ATTR_TEST_STEP_NAME]: "Login step",
						[ATTR_TEST_STEP_TITLE]: "Login step",
						[ATTR_TEST_STEP_CATEGORY]: "test.step",
					}),
				}),
			]),
			expect.any(Object),
		);
	});

	it("creates nested spans for nested steps", async () => {
		await runReporterTest({
			test: {
				title: "should login",
				titlePath: ["", "chromium", "auth.spec.ts", "should login"],
				location: {
					file: "/Users/test/project/test-e2e/auth.spec.ts",
					line: 8,
				},
			},
			result: {
				steps: [
					{
						title: "Login flow",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.100Z"),
						duration: 500,
						location: {
							file: "/Users/test/project/test-e2e/auth.spec.ts",
							line: 11,
						},
						steps: [
							{
								title: "Fill username",
								category: "test.step",
								startTime: new Date("2025-11-06T10:00:00.200Z"),
								duration: 200,
								location: {
									file: "/Users/test/project/test-e2e/auth.spec.ts",
									line: 12,
								},
							},
						],
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Login flow",
						[ATTR_TEST_STEP_TITLE]: "Login flow",
					}),
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Login flow > Fill username",
						[ATTR_TEST_STEP_TITLE]: "Fill username",
					}),
				}),
			]),
			expect.any(Object),
		);
	});

	it("creates spans for multiple sibling steps", async () => {
		await runReporterTest({
			test: {
				title: "test with multiple steps",
				titlePath: ["", "chromium", "test.spec.ts", "test with multiple steps"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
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
						startTime: new Date("2025-11-06T10:00:00.300Z"),
						duration: 300,
					},
					{
						title: "Step 3",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.600Z"),
						duration: 100,
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Step 1",
					}),
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Step 2",
					}),
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Step 3",
					}),
				}),
			]),
			expect.any(Object),
		);
	});

	it("keeps identical steps that start in the same millisecond", async () => {
		// Back-to-back assertions, like expect(body).toContain(...) on
		// consecutive lines, often start within the same millisecond.
		const startTime = new Date("2025-11-06T10:00:00.100Z");
		const assertion = (line: number) => ({
			title: 'Expect "toContain"',
			category: "expect",
			startTime,
			duration: 0,
			location: { file: "/Users/test/project/test-e2e/test.spec.ts", line },
		});

		await runReporterTest({
			test: { title: "robots.txt" },
			result: {
				steps: [
					assertion(6),
					assertion(7),
					assertion(8),
					{
						title: "group",
						category: "test.step",
						startTime,
						duration: 1,
						steps: [assertion(10), assertion(11)],
					},
				],
			},
		});

		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		const assertionLines = spans
			.filter(
				(span: { attributes: Record<string, unknown> }) =>
					span.attributes[ATTR_TEST_STEP_TITLE] === 'Expect "toContain"',
			)
			.map(
				(span: { attributes: Record<string, unknown> }) =>
					span.attributes[ATTR_CODE_LINE_NUMBER],
			);
		expect(assertionLines).toEqual([6, 7, 8, 10, 11]);
	});

	it("creates deeply nested spans (3 levels)", async () => {
		await runReporterTest({
			test: {
				title: "deeply nested test",
				titlePath: ["", "chromium", "test.spec.ts", "deeply nested test"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				steps: [
					{
						title: "Level 1",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.100Z"),
						duration: 500,
						steps: [
							{
								title: "Level 2",
								category: "test.step",
								startTime: new Date("2025-11-06T10:00:00.200Z"),
								duration: 300,
								steps: [
									{
										title: "Level 3",
										category: "test.step",
										startTime: new Date("2025-11-06T10:00:00.300Z"),
										duration: 100,
									},
								],
							},
						],
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Level 1",
						[ATTR_TEST_STEP_TITLE]: "Level 1",
					}),
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Level 1 > Level 2",
						[ATTR_TEST_STEP_TITLE]: "Level 2",
					}),
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Level 1 > Level 2 > Level 3",
						[ATTR_TEST_STEP_TITLE]: "Level 3",
					}),
				}),
			]),
			expect.any(Object),
		);
	});

	it("handles step with error correctly", async () => {
		await runReporterTest({
			test: {
				title: "test with failing step",
				titlePath: ["", "chromium", "test.spec.ts", "test with failing step"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 8,
				},
			},
			result: {
				status: "failed",
				duration: 500,
				steps: [
					{
						title: "Failing step",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.100Z"),
						duration: 200,
						error: {
							message: "Expected element to be visible",
							stack: "Error: Expected element to be visible\n    at ...",
						},
						location: {
							file: "/Users/test/project/test-e2e/test.spec.ts",
							line: 10,
						},
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Failing step",
					}),
					status: {
						code: 2,
						message: "Expected element to be visible",
					}, // ERROR status because it has an error
				}),
			]),
			expect.any(Object),
		);
	});

	it("strips ANSI formatting from step error messages", async () => {
		await runReporterTest({
			test: {
				title: "test with formatted failing step",
				titlePath: [
					"",
					"chromium",
					"test.spec.ts",
					"test with formatted failing step",
				],
			},
			result: {
				status: "failed",
				steps: [
					{
						title: "Formatted failing step",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.100Z"),
						duration: 200,
						error: {
							message:
								'\u001b[2mexpect(\u001b[22m\u001b[31mreceived\u001b[39m\u001b[2m).toBe(\u001b[22m\u001b[32mexpected\u001b[39m\u001b[2m)\u001b[22m\n\nExpected: \u001b[32m"confirmed"\u001b[39m\nReceived: \u001b[31m"submitted"\u001b[39m',
						},
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					status: {
						code: 2,
						message:
							'expect(received).toBe(expected)\n\nExpected: "confirmed"\nReceived: "submitted"',
					},
				}),
			]),
			expect.any(Object),
		);
	});

	it("handles steps without location information", async () => {
		await runReporterTest({
			test: {
				title: "test",
				titlePath: ["", "chromium", "test.spec.ts", "test"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				duration: 500,
				steps: [
					{
						title: "Step without location",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.100Z"),
						duration: 200,
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Step without location",
						[ATTR_TEST_STEP_TITLE]: "Step without location",
						[ATTR_TEST_STEP_CATEGORY]: "test.step",
					}),
				}),
			]),
			expect.any(Object),
		);
	});

	it("handles test with no steps", async () => {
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
				duration: 500,
				steps: [],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			[
				expect.objectContaining({
					name: TEST_SPAN_NAME,
				}),
			],
			expect.any(Object),
		);
	});

	it("includes all step categories", async () => {
		await runReporterTest({
			test: {
				title: "test with mixed step categories",
				titlePath: [
					"",
					"chromium",
					"test.spec.ts",
					"test with mixed step categories",
				],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				duration: 500,
				steps: [
					{
						title: "User step",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.100Z"),
						duration: 200,
					},
					{
						title: "expect.toBeVisible",
						category: "expect",
						startTime: new Date("2025-11-06T10:00:00.300Z"),
						duration: 50,
					},
					{
						title: "page.click",
						category: "pw:api",
						startTime: new Date("2025-11-06T10:00:00.350Z"),
						duration: 100,
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "User step",
						[ATTR_TEST_STEP_TITLE]: "User step",
						[ATTR_TEST_STEP_CATEGORY]: "test.step",
					}),
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "expect.toBeVisible",
						[ATTR_TEST_STEP_TITLE]: "expect.toBeVisible",
						[ATTR_TEST_STEP_CATEGORY]: "expect",
					}),
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "page.click",
						[ATTR_TEST_STEP_TITLE]: "page.click",
						[ATTR_TEST_STEP_CATEGORY]: "pw:api",
					}),
				}),
			]),
			expect.any(Object),
		);
	});

	it("handles complex nested structure with mixed step types", async () => {
		// Nested structure:
		// Step 1 (test.step)
		//   -> SubStep 1.1 (test.step)
		//   -> SubStep 1.2 (expect)
		// Step 2 (test.step)
		await runReporterTest({
			test: {
				title: "complex nested test",
				titlePath: ["", "chromium", "test.spec.ts", "complex nested test"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				duration: 700,
				steps: [
					{
						title: "Step 1",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.100Z"),
						duration: 300,
						steps: [
							{
								title: "SubStep 1.1",
								category: "test.step",
								startTime: new Date("2025-11-06T10:00:00.150Z"),
								duration: 100,
							},
							{
								title: "expect.toBeVisible",
								category: "expect",
								startTime: new Date("2025-11-06T10:00:00.250Z"),
								duration: 50,
							},
						],
					},
					{
						title: "Step 2",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.400Z"),
						duration: 200,
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_SPAN_NAME,
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Step 1",
						[ATTR_TEST_STEP_TITLE]: "Step 1",
					}),
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Step 1 > SubStep 1.1",
						[ATTR_TEST_STEP_TITLE]: "SubStep 1.1",
						[ATTR_TEST_STEP_CATEGORY]: "test.step",
					}),
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Step 1 > expect.toBeVisible",
						[ATTR_TEST_STEP_TITLE]: "expect.toBeVisible",
						[ATTR_TEST_STEP_CATEGORY]: "expect",
					}),
				}),
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "Step 2",
						[ATTR_TEST_STEP_TITLE]: "Step 2",
						[ATTR_TEST_STEP_CATEGORY]: "test.step",
					}),
				}),
			]),
			expect.any(Object),
		);
	});

	it("adds category attribute to step spans", async () => {
		await runReporterTest({
			test: {
				title: "test",
				titlePath: ["", "chromium", "test.spec.ts", "test"],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				duration: 500,
				steps: [
					{
						title: "User defined step",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.100Z"),
						duration: 200,
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "User defined step",
						[ATTR_TEST_STEP_TITLE]: "User defined step",
						[ATTR_TEST_STEP_CATEGORY]: "test.step",
					}),
				}),
			]),
			expect.any(Object),
		);
	});

	it("records the step subtitle and params next to the title", async () => {
		await runReporterTest({
			test: {
				title: "structured steps",
				titlePath: ["", "chromium", "test.spec.ts", "structured steps"],
			},
			result: {
				steps: [
					{
						title: "Click",
						subtitle: "getByRole('button', { name: 'Upgrade' })",
						category: "pw:api",
						params: {
							locator: "getByRole('button', { name: 'Upgrade' })",
							clickCount: 2,
							force: true,
							modifiers: ["Shift"],
							position: { x: 1, y: 2 },
							expected: {},
							timeout: undefined,
						},
					},
					{ title: "Add to cart", category: "test.step" },
				],
			},
		});

		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		const click = spans.find(
			(span: { attributes: Record<string, unknown> }) =>
				span.attributes[ATTR_TEST_STEP_TITLE] === "Click",
		);
		expect(click.attributes).toEqual(
			expect.objectContaining({
				[ATTR_TEST_STEP_NAME]: "Click",
				[ATTR_TEST_STEP_SUBTITLE]: "getByRole('button', { name: 'Upgrade' })",
				"test.step.param.locator": "getByRole('button', { name: 'Upgrade' })",
				"test.step.param.clickCount": 2,
				"test.step.param.force": true,
				"test.step.param.modifiers": ["Shift"],
				"test.step.param.position": '{"x":1,"y":2}',
			}),
		);
		expect(click.attributes).not.toHaveProperty("test.step.param.expected");
		expect(click.attributes).not.toHaveProperty("test.step.param.timeout");

		const userStep = spans.find(
			(span: { attributes: Record<string, unknown> }) =>
				span.attributes[ATTR_TEST_STEP_TITLE] === "Add to cart",
		);
		expect(userStep.attributes).not.toHaveProperty(ATTR_TEST_STEP_SUBTITLE);
	});

	it("keeps a step's params whole, with what the attributes per param leave out", async () => {
		// As Playwright reports them: a regular expression is `{}`.
		const params = {
			locator: "getByRole('combobox')",
			options: [{ valueOrLabel: "DK" }],
			position: { y: 2, x: 1 },
			expected: {},
			value: null,
		};
		const spans = await reportSteps([
			{ title: "Select option", category: "pw:api", params },
			{ title: "Wait for event", category: "pw:api", params: null },
			{ title: "Step", category: "test.step", params: {} },
			{ title: "Click getByRole('button')", category: "pw:api" },
		]);

		const reported = spans.map(
			(span) => span.attributes[ATTR_TEST_STEP_PARAMS],
		);
		expect(JSON.parse(reported[0] as string)).toEqual(params);
		// In the order Playwright reported them.
		expect(
			Object.keys(JSON.parse(reported[0] as string).position as object),
		).toEqual(["y", "x"]);
		expect(reported.slice(1)).toEqual(["null", "{}", undefined]);

		expect(spans[0].attributes).toEqual(
			expect.objectContaining({
				"test.step.param.locator": "getByRole('combobox')",
				"test.step.param.position": '{"y":2,"x":1}',
			}),
		);
	});

	it("numbers each step in the order Playwright reported them", async () => {
		const startTime = new Date("2025-11-06T10:00:00.100Z");
		const spans = await reportSteps([
			{
				title: "Before Hooks",
				category: "hook",
				startTime,
				steps: [
					{
						title: 'Fixture "playwrightOpentelemetry"',
						category: "fixture",
						startTime,
						location: {
							file: "/project/node_modules/playwright-opentelemetry/dist/fixture.mjs",
							line: 1,
						},
						steps: [{ title: "Create context", category: "pw:api", startTime }],
					},
				],
			},
			{
				title: "Checkout",
				startTime,
				steps: [
					{ title: 'Expect "toBe"', category: "expect", startTime },
					{ title: 'Expect "toBe"', category: "expect", startTime },
				],
			},
			{ title: 'Expect "toBe"', category: "expect", startTime },
		]);

		expect(
			spans.map((span) => [
				span.attributes[ATTR_TEST_STEP_NAME],
				span.attributes[ATTR_TEST_STEP_INDEX],
			]),
		).toEqual([
			["Before Hooks", 0],
			// The fixture's own step, 1, is left out.
			["Before Hooks > Create context", 2],
			["Checkout", 3],
			['Checkout > Expect "toBe"', 4],
			['Checkout > Expect "toBe"', 5],
			['Expect "toBe"', 6],
		]);
	});

	it("skips API request steps made by the playwright-opentelemetry fixture", async () => {
		const fixtureFile =
			"/Users/test/project/node_modules/playwright-opentelemetry/dist/fixture.mjs";
		await runReporterTest({
			test: {
				title: "request fixture",
				titlePath: ["", "chromium", "test.spec.ts", "request fixture"],
			},
			result: {
				steps: [
					{
						title: "GET",
						subtitle: "127.0.0.1:3000/internal",
						category: "pw:api",
						params: { url: "http://127.0.0.1:3000/internal", method: "GET" },
						location: { file: fixtureFile, line: 40 },
					},
					{
						title: "Navigate",
						subtitle: "127.0.0.1:3000/page",
						category: "pw:api",
						params: { url: "http://127.0.0.1:3000/page" },
						location: { file: fixtureFile, line: 41 },
					},
					{
						title: "POST",
						subtitle: "127.0.0.1:3000/user",
						category: "pw:api",
						params: { url: "http://127.0.0.1:3000/user", method: "POST" },
						location: {
							file: "/Users/test/project/test-e2e/test.spec.ts",
							line: 12,
						},
					},
				],
			},
		});

		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		const titles = spans.map(
			(span: { attributes: Record<string, unknown> }) =>
				span.attributes[ATTR_TEST_STEP_TITLE],
		);
		expect(titles).not.toContain("GET");
		expect(titles).toContain("Navigate");
		expect(titles).toContain("POST");
	});

	it("skips the fixture's API request steps on Playwright before 1.63", async () => {
		// Older versions report no params: the url is part of the title.
		const fixtureFile =
			"/Users/test/project/node_modules/playwright-opentelemetry/dist/fixture.mjs";
		await runReporterTest({
			test: {
				title: "legacy request fixture",
				titlePath: ["", "chromium", "test.spec.ts", "legacy request fixture"],
			},
			result: {
				steps: [
					{
						title: 'GET "/internal"',
						category: "pw:api",
						location: { file: fixtureFile, line: 40 },
					},
					{
						title: 'Navigate to "/page"',
						category: "pw:api",
						location: { file: fixtureFile, line: 41 },
					},
				],
			},
		});

		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		const titles = spans.map(
			(span: { attributes: Record<string, unknown> }) =>
				span.attributes[ATTR_TEST_STEP_TITLE],
		);
		expect(titles).not.toContain('GET "/internal"');
		expect(titles).toContain('Navigate to "/page"');
	});

	it("skips internal fixture steps from playwright-opentelemetry without causing errors", async () => {
		// This test reproduces a bug where internal fixture steps were being marked
		// with empty marker objects that later caused "Cannot read properties of undefined"
		// errors when trying to serialize spans (specifically accessing startTime.getTime())
		await runReporterTest({
			test: {
				title: "test with internal fixture",
				titlePath: [
					"",
					"chromium",
					"test.spec.ts",
					"test with internal fixture",
				],
				location: {
					file: "/Users/test/project/test-e2e/test.spec.ts",
					line: 5,
				},
			},
			result: {
				duration: 500,
				steps: [
					{
						// This is the internal fixture step that should be skipped
						title: "fixture: page",
						category: "fixture",
						startTime: new Date("2025-11-06T10:00:00.050Z"),
						duration: 50,
						location: {
							file: "/Users/test/project/node_modules/playwright-opentelemetry/dist/fixture.mjs",
							line: 10,
						},
					},
					{
						title: "User step",
						category: "test.step",
						startTime: new Date("2025-11-06T10:00:00.100Z"),
						duration: 200,
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledTimes(1);

		// Verify that the spans array contains valid spans with proper startTime/endTime
		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		for (const span of spans) {
			// Every span must have a valid startTime and endTime (Date objects)
			expect(span.startTime).toBeInstanceOf(Date);
			expect(span.endTime).toBeInstanceOf(Date);
		}

		// The internal fixture step should NOT appear in the spans
		expect(sendSpans).toHaveBeenCalledWith(
			expect.not.arrayContaining([
				expect.objectContaining({
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_TITLE]: "fixture: page",
					}),
				}),
			]),
			expect.any(Object),
		);

		// The user step should still be present
		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "User step",
					}),
				}),
			]),
			expect.any(Object),
		);
	});

	it("skips internal fixture steps from source and cjs package paths", async () => {
		for (const file of [
			"../dist/playwright-opentelemetry-fixture-DTgS7u93.mjs",
			"/Users/test/project/node_modules/playwright-opentelemetry/dist/fixture.cjs",
			"/Users/test/project/node_modules/playwright-opentelemetry/dist/playwright-opentelemetry-fixture-DTgS7u93.mjs",
			"/Users/test/project/playwright-opentelemetry/reporter/src/fixture/playwright-opentelemetry-fixture.ts",
		]) {
			vi.clearAllMocks();

			await runReporterTest({
				test: {
					title: "test with internal fixture path variants",
					titlePath: [
						"",
						"chromium",
						"test.spec.ts",
						"test with internal fixture path variants",
					],
				},
				result: {
					steps: [
						{
							title: "fixture: testTraceContext",
							category: "fixture",
							startTime: new Date("2025-11-06T10:00:00.050Z"),
							duration: 50,
							location: { file, line: 64 },
						},
						{
							title: "User step",
							category: "test.step",
							startTime: new Date("2025-11-06T10:00:00.100Z"),
							duration: 200,
						},
					],
				},
			});

			const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
			expect(spans).toEqual(
				expect.not.arrayContaining([
					expect.objectContaining({
						attributes: expect.objectContaining({
							[ATTR_TEST_STEP_TITLE]: "fixture: testTraceContext",
						}),
					}),
				]),
			);
			expect(spans).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						attributes: expect.objectContaining({
							[ATTR_TEST_STEP_TITLE]: "User step",
						}),
					}),
				]),
			);
		}
	});

	it("keeps nested user work under skipped internal fixture steps", async () => {
		await runReporterTest({
			test: {
				title: "test with nested fixture work",
				titlePath: [
					"",
					"chromium",
					"test.spec.ts",
					"test with nested fixture work",
				],
			},
			result: {
				steps: [
					{
						title: "fixture: page",
						category: "fixture",
						startTime: new Date("2025-11-06T10:00:00.050Z"),
						duration: 300,
						location: {
							file: "/Users/test/project/node_modules/playwright-opentelemetry/dist/fixture.cjs",
							line: 96,
						},
						steps: [
							{
								title: "page.goto",
								category: "pw:api",
								startTime: new Date("2025-11-06T10:00:00.100Z"),
								duration: 100,
							},
						],
					},
				],
			},
		});

		const [spans] = (sendSpans as ReturnType<typeof vi.fn>).mock.calls[0];
		expect(spans).toEqual(
			expect.not.arrayContaining([
				expect.objectContaining({
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_TITLE]: "fixture: page",
					}),
				}),
			]),
		);
		expect(spans).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					parentSpanId: expect.any(String),
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_NAME]: "page.goto",
						[ATTR_TEST_STEP_TITLE]: "page.goto",
					}),
				}),
			]),
		);
	});

	it("keeps user fixture steps that are not from playwright-opentelemetry", async () => {
		await runReporterTest({
			test: {
				title: "test with user fixture",
				titlePath: ["", "chromium", "test.spec.ts", "test with user fixture"],
			},
			result: {
				steps: [
					{
						title: "fixture: loggedInPage",
						category: "fixture",
						startTime: new Date("2025-11-06T10:00:00.050Z"),
						duration: 100,
						location: {
							file: "/Users/test/project/tests/fixtures.ts",
							line: 12,
						},
					},
				],
			},
		});

		expect(sendSpans).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					name: TEST_STEP_SPAN_NAME,
					attributes: expect.objectContaining({
						[ATTR_TEST_STEP_TITLE]: "fixture: loggedInPage",
					}),
				}),
			]),
			expect.any(Object),
		);
	});
});

/** The step spans the reporter sends for a test with these steps. */
async function reportSteps(steps: StepDefinition[]): Promise<Span[]> {
	await runReporterTest({ test: { title: "steps" }, result: { steps } });
	const [spans] = vi.mocked(sendSpans).mock.calls[0];
	return spans.filter((span) => span.name === TEST_STEP_SPAN_NAME);
}
