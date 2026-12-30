import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	ATTR_CODE_COLUMN_NUMBER,
	ATTR_CODE_FILE_PATH,
	ATTR_CODE_LINE_NUMBER,
} from "../src/reporter/otel-attributes";
import {
	ATTR_BROWSER_CONTEXT_ID,
	ATTR_BROWSER_PAGE_ID,
	TEST_STEP_SPAN_NAME,
} from "../src/reporter/reporter-attributes";
import {
	fixtureHandoffDir,
	STEP_ATTRIBUTION_HANDOFF_FILE,
	TRACE_CONTEXT_HANDOFF_FILE,
} from "../src/shared/fixture-handoff";
import { generateSpanId, generateTraceId, type Span } from "../src/shared/otel";
import {
	BROWSER_CONTEXT_WRAPPER_FILE,
	parseStepAttributionHandoff,
	STEP_ATTRIBUTION_ATTACHMENT_NAME,
	type StepAttributionHandoff,
} from "../src/shared/step-attribution";
import {
	DEFAULT_ROOT_DIR,
	retainedTraceAttachment,
	runReporterTest,
	type StepDefinition,
	temporaryOutputDir,
} from "./reporter-harness";

vi.mock("../src/reporter/sender", () => ({
	sendSpans: vi.fn(),
}));

import { sendSpans } from "../src/reporter/sender";

const SPEC_FILE = "multi-actor.spec.ts";
const BASE_TIME_MS = Date.parse("2025-11-06T10:00:00.000Z");

function loc(line: number, column: number) {
	return { file: `${DEFAULT_ROOT_DIR}/${SPEC_FILE}`, line, column };
}

function atMs(offsetMs: number): Date {
	return new Date(BASE_TIME_MS + offsetMs);
}

async function report(
	steps: StepDefinition[],
	handoff: StepAttributionHandoff | string,
): Promise<Span[]> {
	await runReporterTest({
		test: { title: "multi-actor" },
		result: {
			steps,
			attachments: [
				retainedTraceAttachment(),
				{
					name: STEP_ATTRIBUTION_ATTACHMENT_NAME,
					contentType: "application/json",
					body: Buffer.from(
						typeof handoff === "string" ? handoff : JSON.stringify(handoff),
					),
				},
			],
		},
	});
	return vi.mocked(sendSpans).mock.calls[0][0];
}

function stepSpans(spans: Span[]): Span[] {
	return spans.filter((span) => span.name === TEST_STEP_SPAN_NAME);
}

describe("parseStepAttributionHandoff", () => {
	it("filters malformed entries and keeps valid fields including startTime", () => {
		const parsed = parseStepAttributionHandoff(
			JSON.stringify({
				defaultContextId: "ctx-0",
				calls: [
					null,
					{ kind: "unknown", contextId: "ctx-0" },
					{ kind: "call" },
					{
						kind: "call",
						method: "click",
						contextId: "ctx-0",
						pageId: "page-0",
						startTime: 1234,
						location: { file: "a.spec.ts", line: 10, column: 5 },
					},
					{
						kind: "new-context",
						contextId: "ctx-1",
						startTime: "not-a-number",
						location: { file: "a.spec.ts", line: "bad", column: 5 },
					},
				],
			}),
		);

		expect(parsed).toEqual({
			defaultContextId: "ctx-0",
			calls: [
				{
					kind: "call",
					method: "click",
					contextId: "ctx-0",
					pageId: "page-0",
					startTime: 1234,
					location: { file: "a.spec.ts", line: 10, column: 5 },
				},
				{
					kind: "new-context",
					contextId: "ctx-1",
				},
			],
		});
	});
});

describe("PlaywrightOpentelemetryReporter - step attribution", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("stamps browser.context.id and browser.page.id on default context fixture, pw:api, and expect steps", async () => {
		const spans = await report(
			[
				{
					title: "Before Hooks",
					category: "hook",
					steps: [
						{
							title: 'Fixture "browser"',
							category: "fixture",
							steps: [{ title: "Launch browser", category: "pw:api" }],
						},
						{
							title: 'Fixture "context"',
							category: "fixture",
							steps: [{ title: "Create context", category: "pw:api" }],
						},
						{
							title: 'Fixture "page"',
							category: "fixture",
							steps: [{ title: "Create page", category: "pw:api" }],
						},
					],
				},
				{
					title: "Navigate",
					category: "pw:api",
					location: loc(10, 14),
				},
				{
					title: 'Expect "toBeVisible"',
					category: "expect",
					location: loc(11, 42),
				},
				{
					title: 'Expect "toBe"',
					category: "expect",
					location: loc(12, 18),
				},
				{
					title: "After Hooks",
					category: "hook",
					steps: [
						{
							title: 'Fixture "page"',
							category: "fixture",
							steps: [{ title: "Close page", category: "pw:api" }],
						},
						{
							title: 'Fixture "context"',
							category: "fixture",
							steps: [{ title: "Close context", category: "pw:api" }],
						},
					],
				},
			],
			{
				defaultContextId: "ctx-0",
				calls: [
					{ kind: "new-context", contextId: "ctx-0" },
					{
						kind: "call",
						type: "BrowserContext",
						method: "newPage",
						contextId: "ctx-0",
						pageId: "page-0",
					},
					{
						kind: "call",
						type: "Frame",
						method: "goto",
						contextId: "ctx-0",
						pageId: "page-0",
						location: { file: SPEC_FILE, line: 10, column: 14 },
					},
					{
						kind: "call",
						type: "Frame",
						method: "expect",
						contextId: "ctx-0",
						pageId: "page-0",
						location: { file: SPEC_FILE, line: 11, column: 42 },
					},
					{
						kind: "call",
						type: "Page",
						method: "close",
						contextId: "ctx-0",
						pageId: "page-0",
					},
					{
						kind: "call",
						type: "BrowserContext",
						method: "close",
						contextId: "ctx-0",
					},
				],
			},
		);

		const byName = new Map(
			stepSpans(spans).map((span) => [
				span.attributes["test.step.name"],
				span.attributes,
			]),
		);

		expect(byName.get('Before Hooks > Fixture "browser"')).not.toHaveProperty(
			ATTR_BROWSER_CONTEXT_ID,
		);
		expect(
			byName.get('Before Hooks > Fixture "browser" > Launch browser'),
		).not.toHaveProperty(ATTR_BROWSER_CONTEXT_ID);

		expect(byName.get('Before Hooks > Fixture "context"')).toEqual(
			expect.objectContaining({ [ATTR_BROWSER_CONTEXT_ID]: "ctx-0" }),
		);
		expect(
			byName.get('Before Hooks > Fixture "context" > Create context'),
		).toEqual(expect.objectContaining({ [ATTR_BROWSER_CONTEXT_ID]: "ctx-0" }));
		expect(byName.get('Before Hooks > Fixture "page" > Create page')).toEqual(
			expect.objectContaining({
				[ATTR_BROWSER_CONTEXT_ID]: "ctx-0",
				[ATTR_BROWSER_PAGE_ID]: "page-0",
			}),
		);
		expect(byName.get("Navigate")).toEqual(
			expect.objectContaining({
				[ATTR_BROWSER_CONTEXT_ID]: "ctx-0",
				[ATTR_BROWSER_PAGE_ID]: "page-0",
			}),
		);
		expect(byName.get('Expect "toBeVisible"')).toEqual(
			expect.objectContaining({
				[ATTR_BROWSER_CONTEXT_ID]: "ctx-0",
				[ATTR_BROWSER_PAGE_ID]: "page-0",
			}),
		);
		expect(byName.get('Expect "toBe"')).not.toHaveProperty(
			ATTR_BROWSER_CONTEXT_ID,
		);
		expect(byName.get('Expect "toBe"')).not.toHaveProperty(
			ATTR_BROWSER_PAGE_ID,
		);
		expect(byName.get('After Hooks > Fixture "page" > Close page')).toEqual(
			expect.objectContaining({
				[ATTR_BROWSER_CONTEXT_ID]: "ctx-0",
				[ATTR_BROWSER_PAGE_ID]: "page-0",
			}),
		);
		expect(byName.get('After Hooks > Fixture "context"')).toEqual(
			expect.objectContaining({ [ATTR_BROWSER_CONTEXT_ID]: "ctx-0" }),
		);
		expect(
			byName.get('After Hooks > Fixture "context" > Close context'),
		).toEqual(expect.objectContaining({ [ATTR_BROWSER_CONTEXT_ID]: "ctx-0" }));
	});

	it("matches concurrent actors through a shared helper by startTime proximity rather than tree order", async () => {
		// Tree order visits step A (slow, started at +400ms) before step B (fast,
		// started at +10ms), while server calls arrived B first, then A.
		const spans = await report(
			[
				{
					title: "Actor A",
					category: "test.step",
					startTime: atMs(0),
					steps: [
						{
							title: "Click",
							category: "pw:api",
							location: loc(40, 22),
							startTime: atMs(400),
						},
						{
							title: 'Expect "toHaveText"',
							category: "expect",
							location: loc(41, 35),
							startTime: atMs(430),
						},
					],
				},
				{
					title: "Actor B",
					category: "test.step",
					startTime: atMs(0),
					steps: [
						{
							title: "Click",
							category: "pw:api",
							location: loc(40, 22),
							startTime: atMs(10),
						},
						{
							title: 'Expect "toHaveText"',
							category: "expect",
							location: loc(41, 35),
							startTime: atMs(40),
						},
					],
				},
			],
			{
				calls: [
					{
						kind: "call",
						type: "Frame",
						method: "click",
						contextId: "ctx-1",
						pageId: "page-1",
						startTime: BASE_TIME_MS + 11,
						location: { file: SPEC_FILE, line: 40, column: 22 },
					},
					{
						kind: "call",
						type: "Frame",
						method: "expect",
						contextId: "ctx-1",
						pageId: "page-1",
						startTime: BASE_TIME_MS + 41,
						location: { file: SPEC_FILE, line: 41, column: 35 },
					},
					{
						kind: "call",
						type: "Frame",
						method: "click",
						contextId: "ctx-0",
						pageId: "page-0",
						startTime: BASE_TIME_MS + 402,
						location: { file: SPEC_FILE, line: 40, column: 22 },
					},
					{
						kind: "call",
						type: "Frame",
						method: "expect",
						contextId: "ctx-0",
						pageId: "page-0",
						startTime: BASE_TIME_MS + 431,
						location: { file: SPEC_FILE, line: 41, column: 35 },
					},
				],
			},
		);

		const byName = new Map(
			stepSpans(spans).map((span) => [
				span.attributes["test.step.name"],
				[
					span.attributes[ATTR_BROWSER_CONTEXT_ID],
					span.attributes[ATTR_BROWSER_PAGE_ID],
				],
			]),
		);

		expect(byName.get("Actor A > Click")).toEqual(["ctx-0", "page-0"]);
		expect(byName.get('Actor A > Expect "toHaveText"')).toEqual([
			"ctx-0",
			"page-0",
		]);
		expect(byName.get("Actor B > Click")).toEqual(["ctx-1", "page-1"]);
		expect(byName.get('Actor B > Expect "toHaveText"')).toEqual([
			"ctx-1",
			"page-1",
		]);
	});

	it("attributes browser.newPage() Create page steps, toHaveScreenshot async column mismatches, and legacy titles", async () => {
		const spans = await report(
			[
				// Location-less user Create context before default Fixture "context" must not steal ctx-0.
				{ title: "Create context", category: "pw:api" },
				{
					title: "fixture: context",
					category: "fixture",
					steps: [{ title: "browser.newContext", category: "pw:api" }],
				},
				// browser.newPage() emits a Create page step backed by a `new-context` entry with pageId.
				{ title: "Create page", category: "pw:api", location: loc(27, 29) },
				// toHaveScreenshot step reports .toHaveScreenshot( column 21, server reports await column 2.
				{
					title: 'Expect "toHaveScreenshot"',
					category: "expect",
					location: loc(76, 21),
				},
				// Same location with two call types uses preferApiCandidates.
				{
					title: "GET",
					category: "pw:api",
					params: { method: "GET", url: "/api/me" },
					location: loc(80, 10),
				},
				{ title: "Close page", category: "pw:api", location: loc(80, 10) },
			],
			{
				defaultContextId: "ctx-0",
				calls: [
					// Default context has no new-context entry here to exercise insideDefaultContextFixture fallback,
					// while the user location-less Create context has ctx-1.
					{ kind: "new-context", contextId: "ctx-1" },
					{
						kind: "new-context",
						contextId: "ctx-2",
						pageId: "page-2",
						location: { file: SPEC_FILE, line: 27, column: 29 },
					},
					{
						kind: "call",
						method: "expectScreenshot",
						contextId: "ctx-2",
						pageId: "page-2",
						location: { file: SPEC_FILE, line: 76, column: 2 },
					},
					{
						kind: "call",
						type: "Page",
						method: "close",
						contextId: "ctx-2",
						pageId: "page-2",
						location: { file: SPEC_FILE, line: 80, column: 10 },
					},
					{
						kind: "call",
						type: "APIRequestContext",
						method: "fetch",
						contextId: "ctx-1",
						location: { file: SPEC_FILE, line: 80, column: 10 },
					},
				],
			},
		);

		expect(
			stepSpans(spans).map((span) => [
				span.attributes["test.step.name"],
				span.attributes[ATTR_BROWSER_CONTEXT_ID],
				span.attributes[ATTR_BROWSER_PAGE_ID],
			]),
		).toEqual([
			["Create context", "ctx-1", undefined],
			["fixture: context", "ctx-0", undefined],
			["fixture: context > browser.newContext", "ctx-0", undefined],
			["Create page", "ctx-2", "page-2"],
			['Expect "toHaveScreenshot"', "ctx-2", "page-2"],
			["GET", "ctx-1", undefined],
			["Close page", "ctx-2", "page-2"],
		]);
	});

	it("restores user code location and warns once if Playwright exposes the browser context wrapper", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const wrapperLocation = {
			file: BROWSER_CONTEXT_WRAPPER_FILE,
			line: 2,
			column: 15,
		};

		const spans = await report(
			[
				{
					title: "Create context",
					category: "pw:api",
					location: wrapperLocation,
				},
			],
			{
				calls: [
					{
						kind: "new-context",
						contextId: "ctx-0",
						location: { file: SPEC_FILE, line: 9, column: 27 },
					},
				],
			},
		);

		expect(stepSpans(spans)[0].attributes).toEqual(
			expect.objectContaining({
				[ATTR_BROWSER_CONTEXT_ID]: "ctx-0",
				[ATTR_CODE_FILE_PATH]: SPEC_FILE,
				[ATTR_CODE_LINE_NUMBER]: 9,
				[ATTR_CODE_COLUMN_NUMBER]: 27,
			}),
		);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("browser context wrapper as the location"),
		);
		warn.mockRestore();
	});

	it("reads step attribution from the attempt's handoff file", async () => {
		const outputDir = temporaryOutputDir();
		const dir = fixtureHandoffDir(outputDir, "file-0-test-0", 0);
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(
			path.join(dir, TRACE_CONTEXT_HANDOFF_FILE),
			JSON.stringify({
				traceId: generateTraceId(),
				rootSpanId: generateSpanId(),
			}),
		);
		await fs.writeFile(
			path.join(dir, STEP_ATTRIBUTION_HANDOFF_FILE),
			JSON.stringify({
				calls: [
					{
						kind: "call",
						type: "Frame",
						method: "click",
						contextId: "ctx-0",
						pageId: "page-0",
						location: { file: SPEC_FILE, line: 14, column: 15 },
					},
				],
			}),
		);

		await runReporterTest({
			config: { outputDir },
			test: { id: "file-0-test-0", title: "handoff" },
			result: {
				steps: [{ title: "Click", category: "pw:api", location: loc(14, 15) }],
				attachments: [retainedTraceAttachment()],
			},
			includeTraceContextAttachment: false,
		});

		const spans: Span[] = vi.mocked(sendSpans).mock.calls[0][0];
		expect(stepSpans(spans)[0].attributes).toEqual(
			expect.objectContaining({
				[ATTR_BROWSER_CONTEXT_ID]: "ctx-0",
				[ATTR_BROWSER_PAGE_ID]: "page-0",
			}),
		);
	});

	it("degrades gracefully when step attribution data is invalid", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const spans = await report(
			[{ title: "Click", category: "pw:api", location: loc(14, 15) }],
			"not-json",
		);

		expect(stepSpans(spans)).toHaveLength(1);
		expect(stepSpans(spans)[0].attributes).not.toHaveProperty(
			ATTR_BROWSER_CONTEXT_ID,
		);
		expect(stepSpans(spans)[0].attributes).not.toHaveProperty(
			ATTR_BROWSER_PAGE_ID,
		);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining(
				`Ignoring invalid ${STEP_ATTRIBUTION_ATTACHMENT_NAME}`,
			),
		);
		warn.mockRestore();
	});
});
