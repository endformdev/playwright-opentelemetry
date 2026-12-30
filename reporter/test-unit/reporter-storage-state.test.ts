import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ATTR_CODE_LINE_NUMBER } from "../src/reporter/otel-attributes";
import {
	ATTR_CONTEXT_STORAGE_STATE,
	ATTR_CONTEXT_STORAGE_STATE_COOKIE_COUNT,
	ATTR_CONTEXT_STORAGE_STATE_ORIGINS,
	TEST_SPAN_NAME,
	TEST_STEP_SPAN_NAME,
} from "../src/reporter/reporter-attributes";
import {
	fixtureHandoffDir,
	STORAGE_STATE_HANDOFF_FILE,
	TRACE_CONTEXT_HANDOFF_FILE,
} from "../src/shared/fixture-handoff";
import {
	buildOtlpRequest,
	generateSpanId,
	generateTraceId,
	type Span,
} from "../src/shared/otel";
import {
	STORAGE_STATE_ATTACHMENT_NAME,
	type StorageStateHandoff,
} from "../src/shared/storage-state";
import {
	DEFAULT_ROOT_DIR,
	DEFAULT_START_TIME,
	retainedTraceAttachment,
	runReporterTest,
	type StepDefinition,
	temporaryOutputDir,
} from "./reporter-harness";

vi.mock("../src/reporter/sender", () => ({
	sendSpans: vi.fn(),
}));

import { sendSpans } from "../src/reporter/sender";

const SPEC_FILE = "auth.spec.ts";
const T0 = DEFAULT_START_TIME.getTime();

function defaultContextHookStep(): StepDefinition {
	return {
		title: "Before Hooks",
		category: "hook",
		steps: [
			{
				title: 'Fixture "context"',
				category: "fixture",
				steps: [
					{
						title: "Create context",
						category: "pw:api",
					},
				],
			},
		],
	};
}

function createContextStep(
	line: number,
	extra: Partial<StepDefinition> = {},
): StepDefinition {
	return {
		title: "Create context",
		category: "pw:api",
		location: { file: `${DEFAULT_ROOT_DIR}/${SPEC_FILE}`, line, column: 22 },
		...extra,
	};
}

function createPageStep(
	line: number,
	extra: Partial<StepDefinition> = {},
): StepDefinition {
	return {
		title: "Create page",
		category: "pw:api",
		location: { file: `${DEFAULT_ROOT_DIR}/${SPEC_FILE}`, line, column: 22 },
		...extra,
	};
}

function handoffAttachment(handoff: StorageStateHandoff) {
	return {
		name: STORAGE_STATE_ATTACHMENT_NAME,
		contentType: "application/json",
		body: Buffer.from(JSON.stringify(handoff)),
	};
}

function testSpanOf(spans: Span[]): Span {
	return spans.find((span) => span.name === TEST_SPAN_NAME)!;
}

function stepSpansOf(spans: Span[]): Span[] {
	return spans.filter((span) => span.name === TEST_STEP_SPAN_NAME);
}

describe("PlaywrightOpentelemetryReporter - storageState signals", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("omits storageState attributes when unauthenticated or when running without fixture handoff", async () => {
		// Even if `project.use.storageState` is set, the reporter must not emit
		// it without fixture handoff because it cannot see test-level overrides.
		await runReporterTest({
			projectUse: { storageState: ".auth/project.json" },
			test: { title: "reporter-only test" },
			result: {
				steps: [defaultContextHookStep(), createContextStep(10)],
			},
		});

		const spans: Span[] = vi.mocked(sendSpans).mock.calls[0][0];
		for (const span of spans) {
			expect(span.attributes).not.toHaveProperty(ATTR_CONTEXT_STORAGE_STATE);
			expect(span.attributes).not.toHaveProperty(
				ATTR_CONTEXT_STORAGE_STATE_COOKIE_COUNT,
			);
			expect(span.attributes).not.toHaveProperty(
				ATTR_CONTEXT_STORAGE_STATE_ORIGINS,
			);
		}
	});

	it("emits default storageState on playwright.test and default Create context step", async () => {
		await runReporterTest({
			test: { title: "default auth test" },
			result: {
				steps: [defaultContextHookStep()],
				attachments: [
					retainedTraceAttachment(),
					handoffAttachment({
						defaultStorageState: { kind: "path", path: ".auth/owner.json" },
						contexts: [],
					}),
				],
			},
		});

		const spans: Span[] = vi.mocked(sendSpans).mock.calls[0][0];
		expect(testSpanOf(spans).attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/owner.json",
		);
		const createContext = stepSpansOf(spans).find(
			(span) => span.attributes["test.step.title"] === "Create context",
		)!;
		expect(createContext.attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/owner.json",
		);
	});

	it("emits inline storageState summary with zero secret leakage in exported OTLP JSON", async () => {
		await runReporterTest({
			test: { title: "inline auth" },
			result: {
				steps: [defaultContextHookStep()],
				attachments: [
					retainedTraceAttachment(),
					handoffAttachment({
						defaultStorageState: {
							kind: "inline",
							cookieCount: 1,
							origins: ["https://user:pass@app.example.com/login?secret=1"],
						},
						contexts: [],
					}),
				],
			},
		});

		const spans: Span[] = vi.mocked(sendSpans).mock.calls[0][0];
		expect(testSpanOf(spans).attributes).toEqual(
			expect.objectContaining({
				[ATTR_CONTEXT_STORAGE_STATE]: "inline",
				[ATTR_CONTEXT_STORAGE_STATE_COOKIE_COUNT]: 1,
				[ATTR_CONTEXT_STORAGE_STATE_ORIGINS]: ["https://app.example.com"],
			}),
		);

		const otlpJson = JSON.stringify(buildOtlpRequest(spans, "1.65.0"));
		expect(otlpJson).not.toContain("user:pass");
		expect(otlpJson).not.toContain("secret=1");
	});

	it("emits empty reset on playwright.test and default Create context step", async () => {
		await runReporterTest({
			projectUse: { storageState: ".auth/owner.json" },
			test: { title: "empty reset test" },
			result: {
				steps: [defaultContextHookStep()],
				attachments: [
					retainedTraceAttachment(),
					handoffAttachment({
						defaultStorageState: { kind: "empty" },
						contexts: [],
					}),
				],
			},
		});
		const spans: Span[] = vi.mocked(sendSpans).mock.calls[0][0];
		expect(testSpanOf(spans).attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			"empty",
		);
		expect(
			stepSpansOf(spans).find(
				(span) => span.attributes["test.step.title"] === "Create context",
			)!.attributes[ATTR_CONTEXT_STORAGE_STATE],
		).toBe("empty");
	});

	it("pairs concurrent Promise.all calls on the same line by failure status and settlement time without swapping", async () => {
		const handoff: StorageStateHandoff = {
			contexts: [
				// Call 1 (started first, file path): succeeded later (T0 + 250)
				{
					kind: "context",
					storageState: { kind: "path", path: ".auth/admin.json" },
					frames: [{ file: SPEC_FILE, line: 10, column: 30 }],
					startTimeMs: T0 + 100,
					endTimeMs: T0 + 250,
					failed: false,
				},
				// Call 2 (started second, inline): failed earlier (T0 + 130)
				{
					kind: "context",
					storageState: {
						kind: "inline",
						cookieCount: 1,
						origins: ["https://app.example.com"],
					},
					frames: [{ file: SPEC_FILE, line: 10, column: 30 }],
					startTimeMs: T0 + 100,
					endTimeMs: T0 + 130,
					failed: true,
				},
				// Call 3 (concurrent success, file path): settled at T0 + 480
				{
					kind: "context",
					storageState: { kind: "path", path: ".auth/owner.json" },
					frames: [{ file: SPEC_FILE, line: 20, column: 30 }],
					startTimeMs: T0 + 300,
					endTimeMs: T0 + 480,
					failed: false,
				},
				// Call 4 (concurrent success, inline): RPC ran first, settled at T0 + 360
				{
					kind: "context",
					storageState: { kind: "empty" },
					frames: [{ file: SPEC_FILE, line: 20, column: 30 }],
					startTimeMs: T0 + 300,
					endTimeMs: T0 + 360,
					failed: false,
				},
			],
		};

		await runReporterTest({
			test: { title: "concurrent helper contexts" },
			result: {
				steps: [
					// Playwright emitted the fast-failing inline step BEFORE the file-path step:
					createContextStep(10, {
						startTime: new Date(T0 + 105),
						duration: 25,
						error: { message: "invalid cookie" },
					}),
					createContextStep(10, {
						startTime: new Date(T0 + 120),
						duration: 130,
					}),
					// Both succeeded concurrently, inline RPC finished at T0 + 360 first:
					createContextStep(20, {
						startTime: new Date(T0 + 305),
						duration: 55,
					}),
					createContextStep(20, {
						startTime: new Date(T0 + 330),
						duration: 150,
					}),
				],
				attachments: [retainedTraceAttachment(), handoffAttachment(handoff)],
			},
		});

		const contextSteps = stepSpansOf(vi.mocked(sendSpans).mock.calls[0][0]);
		expect(
			contextSteps.map((span) => span.attributes[ATTR_CONTEXT_STORAGE_STATE]),
		).toEqual(["inline", ".auth/admin.json", "empty", ".auth/owner.json"]);
	});

	it("skips pre-RPC failures and separates browser.newPage from browser.newContext", async () => {
		const handoff: StorageStateHandoff = {
			contexts: [
				// Pre-RPC file read error (no Playwright step created) must be ignored:
				{
					kind: "context",
					storageState: { kind: "path", path: ".auth/missing.json" },
					frames: [{ file: SPEC_FILE, line: 15, column: 22 }],
					startTimeMs: T0 + 100,
					endTimeMs: T0 + 105,
					failed: true,
					failedBeforeRpc: true,
				},
				// browser.newPage() creates a Create page step, never claimed by Create context:
				{
					kind: "page",
					storageState: { kind: "path", path: ".auth/page-auth.json" },
					frames: [{ file: SPEC_FILE, line: 15, column: 22 }],
					startTimeMs: T0 + 110,
					endTimeMs: T0 + 160,
					failed: false,
				},
				// Anonymous browser.newContext({ storageState: undefined }) on same line:
				{
					kind: "context",
					frames: [{ file: SPEC_FILE, line: 15, column: 45 }],
					startTimeMs: T0 + 170,
					endTimeMs: T0 + 210,
					failed: false,
				},
			],
		};

		await runReporterTest({
			test: { title: "newPage and pre-RPC isolation" },
			result: {
				steps: [
					createPageStep(15, { startTime: new Date(T0 + 112), duration: 48 }),
					createContextStep(15, {
						startTime: new Date(T0 + 172),
						duration: 38,
					}),
					// Regular context.newPage() on another line gets no storageState:
					createPageStep(40, { startTime: new Date(T0 + 250), duration: 30 }),
				],
				attachments: [retainedTraceAttachment(), handoffAttachment(handoff)],
			},
		});

		const steps = stepSpansOf(vi.mocked(sendSpans).mock.calls[0][0]);
		expect(steps[0].attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/page-auth.json",
		);
		expect(steps[1].attributes).not.toHaveProperty(ATTR_CONTEXT_STORAGE_STATE);
		expect(steps[2].attributes).not.toHaveProperty(ATTR_CONTEXT_STORAGE_STATE);
	});

	it("matches helpers returning without await and multi-line await expressions", async () => {
		const handoff: StorageStateHandoff = {
			contexts: [
				// Sync helper at line 5 called from test at line 30:
				{
					kind: "context",
					storageState: { kind: "path", path: ".auth/helper.json" },
					frames: [
						{ file: SPEC_FILE, line: 5, column: 18 },
						{ file: SPEC_FILE, line: 30, column: 19 },
					],
					startTimeMs: T0 + 100,
					endTimeMs: T0 + 150,
					failed: false,
				},
				// Multi-line `await Promise.all([` at line 40 with call at line 42:
				{
					kind: "context",
					storageState: { kind: "path", path: ".auth/multiline.json" },
					frames: [{ file: SPEC_FILE, line: 42, column: 12 }],
					startTimeMs: T0 + 200,
					endTimeMs: T0 + 250,
					failed: false,
				},
			],
		};

		await runReporterTest({
			test: { title: "helper and multiline matching" },
			result: {
				steps: [
					createContextStep(30, {
						startTime: new Date(T0 + 102),
						duration: 48,
					}),
					createContextStep(40, {
						startTime: new Date(T0 + 202),
						duration: 48,
					}),
				],
				attachments: [retainedTraceAttachment(), handoffAttachment(handoff)],
			},
		});

		const steps = stepSpansOf(vi.mocked(sendSpans).mock.calls[0][0]);
		expect(steps[0].attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/helper.json",
		);
		expect(steps[1].attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/multiline.json",
		);
	});

	it("prevents context.newPage() from stealing a subsequent browser.newPage({ storageState }) record", async () => {
		const handoff: StorageStateHandoff = {
			contexts: [
				{
					kind: "page",
					storageState: { kind: "path", path: ".auth/admin.json" },
					frames: [{ file: SPEC_FILE, line: 5, column: 22 }],
					startTimeMs: T0 + 130,
					endTimeMs: T0 + 150,
					failed: false,
				},
			],
		};

		await runReporterTest({
			test: { title: "context.newPage before browser.newPage" },
			result: {
				steps: [
					// Line 4: context.newPage() ran BEFORE line 5's browser.newPage() started.
					createPageStep(4, { startTime: new Date(T0 + 100), duration: 20 }),
					createPageStep(5, { startTime: new Date(T0 + 131), duration: 19 }),
				],
				attachments: [retainedTraceAttachment(), handoffAttachment(handoff)],
			},
		});

		const steps = stepSpansOf(vi.mocked(sendSpans).mock.calls[0][0]);
		expect(steps[0].attributes).not.toHaveProperty(ATTR_CONTEXT_STORAGE_STATE);
		expect(steps[1].attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/admin.json",
		);
	});

	it("omits attributes rather than guessing when concurrent calls with different storageState tie on timing", async () => {
		const handoff: StorageStateHandoff = {
			contexts: [
				{
					kind: "context",
					storageState: { kind: "path", path: ".auth/a.json" },
					frames: [{ file: SPEC_FILE, line: 10, column: 22 }],
					startTimeMs: T0 + 100,
					endTimeMs: T0 + 102,
					failed: false,
				},
				{
					kind: "context",
					storageState: { kind: "empty" },
					frames: [{ file: SPEC_FILE, line: 10, column: 22 }],
					startTimeMs: T0 + 100,
					endTimeMs: T0 + 102,
					failed: false,
				},
				// Concurrent pair with identical storageState can still be attributed safely:
				{
					kind: "context",
					storageState: { kind: "path", path: ".auth/same.json" },
					frames: [{ file: SPEC_FILE, line: 20, column: 22 }],
					startTimeMs: T0 + 200,
					endTimeMs: T0 + 202,
					failed: false,
				},
				{
					kind: "context",
					storageState: { kind: "path", path: ".auth/same.json" },
					frames: [{ file: SPEC_FILE, line: 20, column: 22 }],
					startTimeMs: T0 + 200,
					endTimeMs: T0 + 202,
					failed: false,
				},
			],
		};

		await runReporterTest({
			test: { title: "ambiguous concurrent timing tie" },
			result: {
				steps: [
					createContextStep(10, { startTime: new Date(T0 + 100), duration: 2 }),
					createContextStep(10, { startTime: new Date(T0 + 100), duration: 2 }),
					createContextStep(20, { startTime: new Date(T0 + 200), duration: 2 }),
					createContextStep(20, { startTime: new Date(T0 + 200), duration: 2 }),
				],
				attachments: [retainedTraceAttachment(), handoffAttachment(handoff)],
			},
		});

		const steps = stepSpansOf(vi.mocked(sendSpans).mock.calls[0][0]);
		expect(steps[0].attributes).not.toHaveProperty(ATTR_CONTEXT_STORAGE_STATE);
		expect(steps[1].attributes).not.toHaveProperty(ATTR_CONTEXT_STORAGE_STATE);
		expect(steps[2].attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/same.json",
		);
		expect(steps[3].attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/same.json",
		);
	});

	it("reads storageState handoff from the attempt's handoff directory", async () => {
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
			path.join(dir, STORAGE_STATE_HANDOFF_FILE),
			JSON.stringify({
				defaultStorageState: { kind: "path", path: ".auth/handoff.json" },
				contexts: [
					{
						kind: "context",
						storageState: { kind: "path", path: ".auth/custom.json" },
						frames: [{ file: SPEC_FILE, line: 42, column: 22 }],
					},
				],
			} satisfies StorageStateHandoff),
		);

		await runReporterTest({
			config: { outputDir },
			test: { id: "file-0-test-0", title: "handoff storageState" },
			result: {
				steps: [defaultContextHookStep(), createContextStep(42)],
				attachments: [retainedTraceAttachment()],
			},
			includeTraceContextAttachment: false,
		});

		const spans: Span[] = vi.mocked(sendSpans).mock.calls[0][0];
		expect(testSpanOf(spans).attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/handoff.json",
		);
		const customStep = stepSpansOf(spans).find(
			(span) => span.attributes[ATTR_CODE_LINE_NUMBER] === 42,
		)!;
		expect(customStep.attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/custom.json",
		);
	});

	it("ignores malformed storageState handoff with a warning", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		await runReporterTest({
			projectUse: { storageState: ".auth/project.json" },
			test: { title: "invalid handoff" },
			result: {
				attachments: [
					retainedTraceAttachment(),
					{
						name: STORAGE_STATE_ATTACHMENT_NAME,
						contentType: "application/json",
						body: Buffer.from("not-json"),
					},
				],
			},
		});

		const spans: Span[] = vi.mocked(sendSpans).mock.calls[0][0];
		expect(testSpanOf(spans).attributes).not.toHaveProperty(
			ATTR_CONTEXT_STORAGE_STATE,
		);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining(
				`Ignoring invalid ${STORAGE_STATE_ATTACHMENT_NAME}`,
			),
		);
		warn.mockRestore();
	});
});
