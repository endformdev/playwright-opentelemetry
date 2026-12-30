import fs from "node:fs/promises";
import path from "node:path";
import { BlobReader, TextWriter, ZipReader } from "@zip.js/zip.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	ATTR_CODE_COLUMN_NUMBER,
	ATTR_CODE_FILE_PATH,
	ATTR_CODE_LINE_NUMBER,
} from "../src/reporter/otel-attributes";
import {
	ATTR_TEST_PHASE,
	ATTR_TEST_STEP_TITLE,
	TEST_STEP_SPAN_NAME,
} from "../src/reporter/reporter-attributes";
import {
	findEnclosingStep,
	type StepWindow,
} from "../src/reporter/test-fetch-matcher";
import {
	fixtureHandoffDir,
	TEST_FETCHES_HANDOFF_FILE,
	TRACE_CONTEXT_HANDOFF_FILE,
} from "../src/shared/fixture-handoff";
import { generateSpanId, generateTraceId, type Span } from "../src/shared/otel";
import {
	type CapturedTestFetch,
	TEST_FETCHES_ATTACHMENT_NAME,
} from "../src/shared/test-fetches";
import {
	DEFAULT_START_TIME,
	retainedTraceAttachment,
	runReporterTest,
	type StepDefinition,
	temporaryOutputDir,
} from "./reporter-harness";

vi.mock("../src/reporter/sender", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../src/reporter/sender")>();
	return {
		...actual,
		sendSpans: vi.fn(),
	};
});

import { sendSpans } from "../src/reporter/sender";

const BASE_MS = DEFAULT_START_TIME.getTime();
const at = (offsetMs: number) => new Date(BASE_MS + offsetMs);
const isoAt = (offsetMs: number) => at(offsetMs).toISOString();

function capturedFetch(
	url: string,
	startOffsetMs: number,
	endOffsetMs: number,
	extra: Partial<CapturedTestFetch> = {},
): CapturedTestFetch {
	return {
		spanId: generateSpanId(),
		method: "GET",
		url,
		startTime: isoAt(startOffsetMs),
		endTime: isoAt(endOffsetMs),
		statusCode: 200,
		responseHeaders: { "content-type": "application/json" },
		location: { file: "checkout.spec.ts", line: 25, column: 10 },
		...extra,
	};
}

async function report(
	steps: StepDefinition[],
	fetches: CapturedTestFetch[] | string,
): Promise<Span[]> {
	await runReporterTest({
		test: { title: "checkout" },
		result: {
			startTime: DEFAULT_START_TIME,
			duration: 2000,
			steps,
			attachments: [
				retainedTraceAttachment(),
				{
					name: TEST_FETCHES_ATTACHMENT_NAME,
					contentType: "application/json",
					body: Buffer.from(
						typeof fetches === "string" ? fetches : JSON.stringify({ fetches }),
					),
				},
			],
		},
	});
	return vi.mocked(sendSpans).mock.calls[0][0];
}

function findStepSpan(
	spans: Span[],
	title: string,
	phase?: "before" | "after",
): Span {
	const match = spans.find(
		(span) =>
			span.name === TEST_STEP_SPAN_NAME &&
			span.attributes[ATTR_TEST_STEP_TITLE] === title &&
			span.attributes[ATTR_TEST_PHASE] === phase,
	);
	if (!match) {
		throw new Error(`Missing step span "${title}" (phase=${String(phase)})`);
	}
	return match;
}

function findFetchSpan(spans: Span[], pathName: string): Span {
	const match = spans.find(
		(span) =>
			span.name.startsWith("HTTP ") && span.attributes["url.path"] === pathName,
	);
	if (!match) {
		throw new Error(`Missing fetch span for path "${pathName}"`);
	}
	return match;
}

describe("PlaywrightOpentelemetryReporter - test worker fetch attribution", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("attributes phase, enclosing step parent, and call-site across the test lifecycle", async () => {
		const setupFixtureFetch = capturedFetch(
			"https://api.example.com/setup-fixture",
			30,
			80,
			{ location: { file: "fixtures/seed.ts", line: 12, column: 18 } },
		);
		const beforeEachFetch = capturedFetch(
			"https://api.example.com/before-each",
			130,
			170,
			{ location: { file: "checkout.spec.ts", line: 20, column: 9 } },
		);
		const bodyFetch = capturedFetch("https://api.example.com/body", 320, 360, {
			method: "POST",
			statusCode: 201,
			location: { file: "checkout.spec.ts", line: 40, column: 11 },
		});
		const nestedStepFetch = capturedFetch(
			"https://api.example.com/nested-step",
			470,
			510,
			{ location: { file: "checkout.spec.ts", line: 48, column: 15 } },
		);
		const afterEachFetch = capturedFetch(
			"https://api.example.com/after-each",
			730,
			770,
			{ location: { file: "checkout.spec.ts", line: 60, column: 9 } },
		);
		const teardownFixtureFetch = capturedFetch(
			"https://api.example.com/teardown-fixture",
			830,
			870,
			{ location: { file: "fixtures/seed.ts", line: 28, column: 18 } },
		);

		const spans = await report(
			[
				{
					title: "Before Hooks",
					category: "hook",
					startTime: at(0),
					duration: 200,
					steps: [
						{
							title: 'Fixture "seed"',
							category: "fixture",
							startTime: at(10),
							duration: 90,
						},
						{
							title: "beforeEach hook",
							category: "hook",
							startTime: at(110),
							duration: 80,
						},
					],
				},
				{
					title: "Outer step",
					category: "test.step",
					startTime: at(400),
					duration: 200,
					steps: [
						{
							title: "Inner step",
							category: "test.step",
							startTime: at(450),
							duration: 100,
						},
					],
				},
				{
					title: "After Hooks",
					category: "hook",
					startTime: at(700),
					duration: 200,
					steps: [
						{
							title: "afterEach hook",
							category: "hook",
							startTime: at(710),
							duration: 80,
						},
						{
							title: 'Fixture "seed"',
							category: "fixture",
							startTime: at(810),
							duration: 80,
						},
					],
				},
			],
			[
				setupFixtureFetch,
				beforeEachFetch,
				bodyFetch,
				nestedStepFetch,
				afterEachFetch,
				teardownFixtureFetch,
			],
		);

		const testSpan = spans[0];
		const setupFixtureStep = findStepSpan(spans, 'Fixture "seed"', "before");
		const beforeEachStep = findStepSpan(spans, "beforeEach hook", "before");
		const innerStep = findStepSpan(spans, "Inner step", undefined);
		const afterEachStep = findStepSpan(spans, "afterEach hook", "after");
		const teardownFixtureStep = findStepSpan(spans, 'Fixture "seed"', "after");

		const setupSpan = findFetchSpan(spans, "/setup-fixture");
		expect(setupSpan.spanId).toBe(setupFixtureFetch.spanId);
		expect(setupSpan.parentSpanId).toBe(setupFixtureStep.spanId);
		expect(setupSpan.attributes).toEqual(
			expect.objectContaining({
				[ATTR_TEST_PHASE]: "before",
				[ATTR_CODE_FILE_PATH]: "fixtures/seed.ts",
				[ATTR_CODE_LINE_NUMBER]: 12,
				[ATTR_CODE_COLUMN_NUMBER]: 18,
			}),
		);

		const beforeEachSpan = findFetchSpan(spans, "/before-each");
		expect(beforeEachSpan.parentSpanId).toBe(beforeEachStep.spanId);
		expect(beforeEachSpan.attributes[ATTR_TEST_PHASE]).toBe("before");

		const bodySpan = findFetchSpan(spans, "/body");
		expect(bodySpan.parentSpanId).toBe(testSpan.spanId);
		expect(bodySpan.name).toBe("HTTP POST");
		expect(bodySpan.attributes["http.response.status_code"]).toBe(201);
		expect(bodySpan.attributes).not.toHaveProperty(ATTR_TEST_PHASE);
		expect(bodySpan.attributes[ATTR_CODE_FILE_PATH]).toBe("checkout.spec.ts");
		expect(bodySpan.attributes[ATTR_CODE_LINE_NUMBER]).toBe(40);
		expect(bodySpan.attributes[ATTR_CODE_COLUMN_NUMBER]).toBe(11);

		const nestedSpan = findFetchSpan(spans, "/nested-step");
		expect(nestedSpan.parentSpanId).toBe(innerStep.spanId);
		expect(nestedSpan.attributes).not.toHaveProperty(ATTR_TEST_PHASE);

		const afterEachSpan = findFetchSpan(spans, "/after-each");
		expect(afterEachSpan.parentSpanId).toBe(afterEachStep.spanId);
		expect(afterEachSpan.attributes[ATTR_TEST_PHASE]).toBe("after");

		const teardownSpan = findFetchSpan(spans, "/teardown-fixture");
		expect(teardownSpan.parentSpanId).toBe(teardownFixtureStep.spanId);
		expect(teardownSpan.attributes[ATTR_TEST_PHASE]).toBe("after");
		expect(teardownSpan.attributes[ATTR_CODE_FILE_PATH]).toBe(
			"fixtures/seed.ts",
		);
		expect(teardownSpan.attributes[ATTR_CODE_LINE_NUMBER]).toBe(28);
	});

	it("preserves explicit withSpan parentSpanId while still attaching hook phase", async () => {
		const beforeCustomParentId = generateSpanId();
		const bodyCustomParentId = generateSpanId();
		const afterCustomParentId = generateSpanId();

		const spans = await report(
			[
				{
					title: "Before Hooks",
					category: "hook",
					startTime: at(0),
					duration: 100,
					steps: [
						{
							title: "beforeEach hook",
							category: "hook",
							startTime: at(10),
							duration: 80,
						},
					],
				},
				{
					title: "Checkout",
					category: "test.step",
					startTime: at(200),
					duration: 100,
				},
				{
					title: "After Hooks",
					category: "hook",
					startTime: at(400),
					duration: 100,
				},
			],
			[
				capturedFetch("https://api.example.com/in-before-custom", 20, 60, {
					parentSpanId: beforeCustomParentId,
				}),
				capturedFetch("https://api.example.com/in-body-custom", 220, 260, {
					parentSpanId: bodyCustomParentId,
				}),
				capturedFetch("https://api.example.com/in-after-custom", 420, 460, {
					parentSpanId: afterCustomParentId,
				}),
			],
		);

		const beforeSpan = findFetchSpan(spans, "/in-before-custom");
		expect(beforeSpan.parentSpanId).toBe(beforeCustomParentId);
		expect(beforeSpan.attributes[ATTR_TEST_PHASE]).toBe("before");

		const bodySpan = findFetchSpan(spans, "/in-body-custom");
		expect(bodySpan.parentSpanId).toBe(bodyCustomParentId);
		expect(bodySpan.attributes).not.toHaveProperty(ATTR_TEST_PHASE);

		const afterSpan = findFetchSpan(spans, "/in-after-custom");
		expect(afterSpan.parentSpanId).toBe(afterCustomParentId);
		expect(afterSpan.attributes[ATTR_TEST_PHASE]).toBe("after");
	});

	it("does not parent sibling fetch calls under concurrent pw:api or expect steps", async () => {
		const spans = await report(
			[
				{
					title: "Navigate",
					category: "pw:api",
					startTime: at(100),
					duration: 200,
				},
				{
					title: 'Expect "toBeVisible"',
					category: "expect",
					startTime: at(350),
					duration: 100,
				},
			],
			[
				capturedFetch("https://api.example.com/during-goto", 150, 200),
				capturedFetch("https://api.example.com/during-expect", 370, 400),
			],
		);

		const testSpan = spans[0];
		expect(findFetchSpan(spans, "/during-goto").parentSpanId).toBe(
			testSpan.spanId,
		);
		expect(findFetchSpan(spans, "/during-expect").parentSpanId).toBe(
			testSpan.spanId,
		);
	});

	it("marks 4xx/5xx responses, rejected fetches, and abandoned fetches with error status", async () => {
		const spans = await report(
			[],
			[
				capturedFetch("https://api.example.com/not-found", 100, 120, {
					statusCode: 404,
				}),
				capturedFetch("https://api.example.com/down", 200, 210, {
					statusCode: undefined,
					responseHeaders: undefined,
					errorType: "TypeError",
					errorMessage: "fetch failed",
				}),
				capturedFetch("https://api.example.com/abandoned", 300, 500, {
					statusCode: undefined,
					responseHeaders: undefined,
					abandoned: true,
					errorMessage: "Fetch still pending when test ended",
				}),
				capturedFetch("https://api.example.com/in-flight", 350, 350, {
					endTime: undefined,
					statusCode: undefined,
					responseHeaders: undefined,
				}),
			],
		);

		const notFound = findFetchSpan(spans, "/not-found");
		expect(notFound.status).toEqual({ code: 2 });
		expect(notFound.attributes["error.type"]).toBe("404");

		const down = findFetchSpan(spans, "/down");
		expect(down.status).toEqual({ code: 2, message: "fetch failed" });
		expect(down.attributes["error.type"]).toBe("TypeError");

		const abandoned = findFetchSpan(spans, "/abandoned");
		expect(abandoned.status).toEqual({
			code: 2,
			message: "Fetch still pending when test ended",
		});
		expect(abandoned.startTime).toEqual(at(300));
		expect(abandoned.endTime).toEqual(at(500));

		const inFlight = findFetchSpan(spans, "/in-flight");
		expect(inFlight.status).toEqual({
			code: 2,
			message: "Fetch still pending when test ended",
		});
		expect(inFlight.startTime).toEqual(at(350));
		expect(inFlight.endTime).toEqual(at(350));
	});

	it("reads test fetches from the handoff directory and writes them to trace zip without duplicating fixture spans", async () => {
		const outputDir = temporaryOutputDir();
		const dir = fixtureHandoffDir(outputDir, "file-0-test-0", 0);
		const traceId = generateTraceId();
		const rootSpanId = generateSpanId();
		const fetchSpanId = "1234567890abcdef";
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(
			path.join(dir, TRACE_CONTEXT_HANDOFF_FILE),
			JSON.stringify({ traceId, rootSpanId }),
		);
		await fs.writeFile(
			path.join(dir, TEST_FETCHES_HANDOFF_FILE),
			JSON.stringify({
				fetches: [
					capturedFetch("https://api.example.com/from-file", 20, 60, {
						spanId: fetchSpanId,
					}),
				],
			}),
		);

		await runReporterTest({
			config: { outputDir },
			playwrightOpentelemetry: { storeTraceZip: true },
			test: {
				id: "file-0-test-0",
				title: "from handoff file",
				location: {
					file: "/Users/test/project/test-e2e/checkout.spec.ts",
					line: 10,
				},
			},
			result: {
				startTime: DEFAULT_START_TIME,
				duration: 500,
				steps: [
					{
						title: "Before Hooks",
						category: "hook",
						startTime: at(0),
						duration: 100,
						steps: [
							{
								title: 'Fixture "seed"',
								category: "fixture",
								startTime: at(10),
								duration: 80,
							},
						],
					},
				],
				attachments: [retainedTraceAttachment()],
			},
			includeTraceContextAttachment: false,
		});

		const zipPath = path.join(
			outputDir,
			"checkout.spec.ts:10-file-0-test-0-pw-otel.zip",
		);
		const zipBuffer = await fs.readFile(zipPath);
		const reader = new ZipReader(new BlobReader(new Blob([zipBuffer])));
		try {
			const entries = await reader.getEntries();
			const entryNames = entries.map((e) => e.filename);
			expect(entryNames).toContain("traces/playwright-opentelemetry.json");
			expect(entryNames).not.toContain("traces/playwright-fixture-spans.json");

			const mainEntry = entries.find(
				(e) => e.filename === "traces/playwright-opentelemetry.json",
			);
			expect(mainEntry && !mainEntry.directory).toBe(true);
			if (!mainEntry || mainEntry.directory) {
				throw new Error(
					"Expected file entry traces/playwright-opentelemetry.json",
				);
			}
			const otlp = JSON.parse(await mainEntry.getData(new TextWriter()));
			const spans = otlp.resourceSpans.flatMap(
				(r: {
					scopeSpans: Array<{ spans: Array<{ spanId: string; name: string }> }>;
				}) => r.scopeSpans.flatMap((s) => s.spans),
			);
			expect(
				spans.find((s: { spanId: string }) => s.spanId === fetchSpanId),
			).toBeDefined();
		} finally {
			await reader.close();
		}
	});

	it("ignores malformed test-fetches handoff with a warning", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const spans = await report([], "not-json");

		expect(spans).toHaveLength(1);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining(
				`Ignoring invalid ${TEST_FETCHES_ATTACHMENT_NAME}`,
			),
		);
		warn.mockRestore();
	});

	it("falls back to common ancestor or root when concurrent steps overlap a fetch", async () => {
		const spans = await report(
			[
				{
					title: "Before Hooks",
					category: "hook",
					startTime: at(0),
					duration: 200,
					steps: [
						{
							title: 'Fixture "a"',
							category: "fixture",
							startTime: at(10),
							duration: 150,
						},
						{
							title: 'Fixture "b"',
							category: "fixture",
							startTime: at(20),
							duration: 100,
						},
					],
				},
				{
					title: "Branch A",
					category: "test.step",
					startTime: at(300),
					duration: 100,
				},
				{
					title: "Branch B",
					category: "test.step",
					startTime: at(300),
					duration: 200,
				},
			],
			[
				capturedFetch("https://api.example.com/concurrent-fixtures", 40, 80),
				capturedFetch("https://api.example.com/concurrent-steps", 320, 360),
			],
		);

		const testSpan = spans[0];
		const beforeHooksStep = findStepSpan(spans, "Before Hooks", "before");

		const fixtureFetch = findFetchSpan(spans, "/concurrent-fixtures");
		expect(fixtureFetch.parentSpanId).toBe(beforeHooksStep.spanId);
		expect(fixtureFetch.attributes[ATTR_TEST_PHASE]).toBe("before");

		const bodyFetch = findFetchSpan(spans, "/concurrent-steps");
		expect(bodyFetch.parentSpanId).toBe(testSpan.spanId);
		expect(bodyFetch.attributes).not.toHaveProperty(ATTR_TEST_PHASE);
	});
});

describe("findEnclosingStep edge cases", () => {
	function win(
		spanId: string,
		startMs: number,
		endMs: number,
		depth = 0,
		extra: Partial<StepWindow> = {},
	): StepWindow {
		return {
			spanId,
			startMs,
			endMs,
			depth,
			order: 0,
			...extra,
		};
	}

	it("does not misclassify a body fetch starting on the exact millisecond Before Hooks ends", () => {
		const steps = [win("before", 1000, 1050, 0, { phase: "before" })];

		expect(findEnclosingStep(steps, 1050, 1051)).toBeUndefined();
		expect(findEnclosingStep(steps, 1050, 1070)).toBeUndefined();
	});

	it("requires strict interior containment for zero-duration fetches to avoid boundary misattribution", () => {
		const steps = [
			win("before", 1000, 1050, 0, { phase: "before", order: 0 }),
			win("fixture", 1010, 1040, 1, {
				parentSpanId: "before",
				phase: "before",
				order: 1,
			}),
			win("zero-ms-fixture", 1045, 1045, 1, {
				parentSpanId: "before",
				phase: "before",
				order: 2,
			}),
			win("body-step", 1050, 1080, 0, { order: 3 }),
			win("after", 1090, 1120, 0, { phase: "after", order: 4 }),
		];

		// Strictly inside a nested fixture -> attributes to that fixture.
		expect(findEnclosingStep(steps, 1025, 1025)?.spanId).toBe("fixture");
		// On a 0ms child fixture boundary -> falls back to strictly enclosing Before Hooks.
		expect(findEnclosingStep(steps, 1045, 1045)?.spanId).toBe("before");
		// On the boundary between Before Hooks and body-step -> conservatively falls back to root.
		expect(findEnclosingStep(steps, 1050, 1050)).toBeUndefined();
		// On the exact millisecond After Hooks starts -> conservatively falls back to root.
		expect(findEnclosingStep(steps, 1090, 1090)).toBeUndefined();
	});

	it("does not parent a fetch under a preceding 0ms child fixture when the enclosing hook contains the fetch", () => {
		const steps = [
			win("before-hooks", 615, 621, 0, { phase: "before", order: 0 }),
			win("before-each", 615, 619, 1, {
				parentSpanId: "before-hooks",
				phase: "before",
				order: 1,
			}),
			win("zero-ms-fixture", 617, 617, 2, {
				parentSpanId: "before-each",
				phase: "before",
				order: 2,
			}),
		];

		expect(findEnclosingStep(steps, 617, 618)?.spanId).toBe("before-each");
	});

	it("falls back to the lowest common ancestor for ambiguous concurrent sibling steps", () => {
		const steps = [
			win("outer", 1000, 1200, 0, { order: 0 }),
			win("short", 1010, 1060, 1, { parentSpanId: "outer", order: 1 }),
			win("long", 1010, 1180, 1, { parentSpanId: "outer", order: 2 }),
		];

		expect(findEnclosingStep(steps, 1020, 1050)?.spanId).toBe("outer");
	});

	it("falls back to root when top-level concurrent steps both contain a fetch", () => {
		const steps = [
			win("short", 1000, 1060, 0, { order: 0 }),
			win("long", 1000, 1180, 0, { order: 1 }),
		];

		expect(findEnclosingStep(steps, 1020, 1050)).toBeUndefined();
	});

	it("attributes an unawaited fetch that outlives its enclosing fixture tree to that fixture", () => {
		const steps = [
			win("before", 1000, 1050, 0, { phase: "before", order: 0 }),
			win("fixture", 1010, 1040, 1, {
				parentSpanId: "before",
				phase: "before",
				order: 1,
			}),
		];

		expect(findEnclosingStep(steps, 1020, 1200)?.spanId).toBe("fixture");
	});
});
