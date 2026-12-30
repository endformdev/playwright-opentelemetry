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

function loc(line: number, column: number) {
	return { file: `${DEFAULT_ROOT_DIR}/${SPEC_FILE}`, line, column };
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
						{ title: 'Fixture "page"', category: "fixture" },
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
		expect(byName.get('After Hooks > Fixture "context"')).toEqual(
			expect.objectContaining({ [ATTR_BROWSER_CONTEXT_ID]: "ctx-0" }),
		);
		expect(
			byName.get('After Hooks > Fixture "context" > Close context'),
		).toEqual(expect.objectContaining({ [ATTR_BROWSER_CONTEXT_ID]: "ctx-0" }));
	});

	it("attributes multi-actor Create context steps (including async await column differences) and shared helper calls in order", async () => {
		const spans = await report(
			[
				// Playwright async stack reports `await` column (19), wrapper records `.newContext(` column (33).
				{ title: "Create context", category: "pw:api", location: loc(5, 19) },
				{ title: "Create context", category: "pw:api", location: loc(8, 19) },
				{ title: "Create page", category: "pw:api", location: loc(10, 30) },
				{ title: "Create page", category: "pw:api", location: loc(11, 30) },
				// Same helper line called for owner then member.
				{ title: "Click", category: "pw:api", location: loc(40, 22) },
				{ title: "Click", category: "pw:api", location: loc(40, 22) },
				{ title: "Close context", category: "pw:api", location: loc(20, 3) },
				{ title: "Close context", category: "pw:api", location: loc(21, 3) },
			],
			{
				calls: [
					{
						kind: "new-context",
						contextId: "ctx-0",
						location: { file: SPEC_FILE, line: 5, column: 33 },
					},
					{
						kind: "new-context",
						contextId: "ctx-1",
						location: { file: SPEC_FILE, line: 8, column: 33 },
					},
					{
						kind: "call",
						type: "BrowserContext",
						method: "newPage",
						contextId: "ctx-0",
						pageId: "page-0",
						location: { file: SPEC_FILE, line: 10, column: 30 },
					},
					{
						kind: "call",
						type: "BrowserContext",
						method: "newPage",
						contextId: "ctx-1",
						pageId: "page-1",
						location: { file: SPEC_FILE, line: 11, column: 30 },
					},
					{
						kind: "call",
						type: "Frame",
						method: "click",
						contextId: "ctx-0",
						pageId: "page-0",
						location: { file: SPEC_FILE, line: 40, column: 22 },
					},
					{
						kind: "call",
						type: "Frame",
						method: "click",
						contextId: "ctx-1",
						pageId: "page-1",
						location: { file: SPEC_FILE, line: 40, column: 22 },
					},
					{
						kind: "call",
						type: "BrowserContext",
						method: "close",
						contextId: "ctx-1",
						location: { file: SPEC_FILE, line: 20, column: 3 },
					},
					{
						kind: "call",
						type: "BrowserContext",
						method: "close",
						contextId: "ctx-0",
						location: { file: SPEC_FILE, line: 21, column: 3 },
					},
				],
			},
		);

		expect(
			stepSpans(spans).map((span) => [
				span.attributes["test.step.title"],
				span.attributes[ATTR_BROWSER_CONTEXT_ID],
				span.attributes[ATTR_BROWSER_PAGE_ID],
			]),
		).toEqual([
			["Create context", "ctx-0", undefined],
			["Create context", "ctx-1", undefined],
			["Create page", "ctx-0", "page-0"],
			["Create page", "ctx-1", "page-1"],
			["Click", "ctx-0", "page-0"],
			["Click", "ctx-1", "page-1"],
			["Close context", "ctx-1", undefined],
			["Close context", "ctx-0", undefined],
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
