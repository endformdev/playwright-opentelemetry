import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	ATTR_CODE_COLUMN_NUMBER,
	ATTR_CODE_FILE_PATH,
	ATTR_CODE_LINE_NUMBER,
} from "../src/reporter/otel-attributes";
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
	BROWSER_CONTEXT_WRAPPER_FILE,
	STORAGE_STATE_ATTACHMENT_NAME,
	type StorageStateHandoff,
} from "../src/shared/storage-state";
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

const SPEC_FILE = "auth.spec.ts";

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

	it("omits storageState attributes when unauthenticated", async () => {
		await runReporterTest({
			test: { title: "anonymous test" },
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

	it("emits sanitized project-level file path on playwright.test and default Create context step", async () => {
		await runReporterTest({
			projectUse: {
				storageState: `${DEFAULT_ROOT_DIR}/.auth/owner.json`,
			},
			test: { title: "project auth test" },
			result: {
				steps: [defaultContextHookStep()],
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

	it("sanitizes inline project-level storageState with zero secret leakage in exported OTLP JSON", async () => {
		await runReporterTest({
			projectUse: {
				contextOptions: {
					storageState: {
						cookies: [
							{
								name: "auth_session",
								value: "top-secret-cookie-val",
								domain: "app.example.com",
								path: "/",
							},
						],
						origins: [
							{
								origin: "https://user:pass@app.example.com/login?secret=1",
								localStorage: [
									{ name: "jwt_key", value: "top-secret-localstorage-val" },
								],
							},
						],
					},
				},
			},
			test: { title: "inline project auth" },
			result: {
				steps: [defaultContextHookStep()],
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
		for (const secret of [
			"auth_session",
			"top-secret-cookie-val",
			"jwt_key",
			"top-secret-localstorage-val",
			"user:pass",
			"secret=1",
		]) {
			expect(otlpJson).not.toContain(secret);
		}
	});

	it("honors fixture handoff overrides including empty reset and explicit undefined", async () => {
		// Case 1: test.use({ storageState: { cookies: [], origins: [] } })
		const emptyReset: StorageStateHandoff = {
			hasDefaultStorageState: true,
			defaultStorageState: { kind: "empty" },
			contexts: [],
		};
		await runReporterTest({
			projectUse: { storageState: ".auth/owner.json" },
			test: { title: "empty reset test" },
			result: {
				steps: [defaultContextHookStep()],
				attachments: [
					retainedTraceAttachment(),
					{
						name: STORAGE_STATE_ATTACHMENT_NAME,
						contentType: "application/json",
						body: Buffer.from(JSON.stringify(emptyReset)),
					},
				],
			},
		});
		const resetSpans: Span[] = vi.mocked(sendSpans).mock.calls[0][0];
		expect(testSpanOf(resetSpans).attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			"empty",
		);
		expect(
			stepSpansOf(resetSpans).find(
				(span) => span.attributes["test.step.title"] === "Create context",
			)!.attributes[ATTR_CONTEXT_STORAGE_STATE],
		).toBe("empty");

		// Case 2: test.use({ storageState: undefined }) overrides project default
		vi.clearAllMocks();
		const undefinedReset: StorageStateHandoff = {
			hasDefaultStorageState: true,
			contexts: [],
		};
		await runReporterTest({
			projectUse: { storageState: ".auth/owner.json" },
			test: { title: "undefined reset test" },
			result: {
				steps: [defaultContextHookStep()],
				attachments: [
					retainedTraceAttachment(),
					{
						name: STORAGE_STATE_ATTACHMENT_NAME,
						contentType: "application/json",
						body: Buffer.from(JSON.stringify(undefinedReset)),
					},
				],
			},
		});
		const undefinedSpans: Span[] = vi.mocked(sendSpans).mock.calls[0][0];
		expect(testSpanOf(undefinedSpans).attributes).not.toHaveProperty(
			ATTR_CONTEXT_STORAGE_STATE,
		);
		expect(
			stepSpansOf(undefinedSpans).find(
				(span) => span.attributes["test.step.title"] === "Create context",
			)!.attributes,
		).not.toHaveProperty(ATTR_CONTEXT_STORAGE_STATE);
	});

	it("attaches custom browser.newContext({ storageState }) metadata to matching Create context steps", async () => {
		const handoff: StorageStateHandoff = {
			hasDefaultStorageState: true,
			defaultStorageState: { kind: "path", path: ".auth/owner.json" },
			contexts: [
				{
					storageState: { kind: "path", path: ".auth/admin.json" },
					location: { file: SPEC_FILE, line: 15, column: 22 },
				},
				{
					storageState: {
						kind: "inline",
						cookieCount: 3,
						origins: ["https://billing.example.com"],
					},
					location: { file: SPEC_FILE, line: 20, column: 22 },
				},
				{
					// Same line as next call (e.g. loop/helper): paired in order!
					location: { file: SPEC_FILE, line: 25, column: 22 },
				},
				{
					storageState: { kind: "empty" },
					location: { file: SPEC_FILE, line: 25, column: 22 },
				},
			],
		};

		await runReporterTest({
			projectUse: { storageState: ".auth/owner.json" },
			test: { title: "multi-context auth" },
			result: {
				steps: [
					defaultContextHookStep(),
					createContextStep(15),
					createContextStep(20, { title: "browser.newContext" }),
					createContextStep(25),
					createContextStep(25),
				],
				attachments: [
					retainedTraceAttachment(),
					{
						name: STORAGE_STATE_ATTACHMENT_NAME,
						contentType: "application/json",
						body: Buffer.from(JSON.stringify(handoff)),
					},
				],
			},
		});

		const spans: Span[] = vi.mocked(sendSpans).mock.calls[0][0];
		expect(testSpanOf(spans).attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/owner.json",
		);

		const contextSteps = stepSpansOf(spans).filter(
			(span) =>
				span.attributes["test.step.title"] === "Create context" ||
				span.attributes["test.step.title"] === "browser.newContext",
		);
		expect(contextSteps).toHaveLength(5);
		expect(contextSteps[0].attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/owner.json",
		);
		expect(contextSteps[1].attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/admin.json",
		);
		expect(contextSteps[2].attributes).toEqual(
			expect.objectContaining({
				[ATTR_CONTEXT_STORAGE_STATE]: "inline",
				[ATTR_CONTEXT_STORAGE_STATE_COOKIE_COUNT]: 3,
				[ATTR_CONTEXT_STORAGE_STATE_ORIGINS]: ["https://billing.example.com"],
			}),
		);
		expect(contextSteps[3].attributes).not.toHaveProperty(
			ATTR_CONTEXT_STORAGE_STATE,
		);
		expect(contextSteps[4].attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			"empty",
		);
	});

	it("recovers call site and warns once if Playwright reports the wrapper file as step location", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const wrapperLocation = {
			file: BROWSER_CONTEXT_WRAPPER_FILE,
			line: 5,
			column: 20,
		};
		const handoff: StorageStateHandoff = {
			hasDefaultStorageState: false,
			contexts: [
				{
					storageState: { kind: "path", path: ".auth/admin.json" },
					location: { file: SPEC_FILE, line: 33, column: 18 },
				},
			],
		};

		await runReporterTest({
			test: { title: "visible wrapper fallback" },
			result: {
				steps: [createContextStep(0, { location: wrapperLocation })],
				attachments: [
					retainedTraceAttachment(),
					{
						name: STORAGE_STATE_ATTACHMENT_NAME,
						contentType: "application/json",
						body: Buffer.from(JSON.stringify(handoff)),
					},
				],
			},
		});

		const spans: Span[] = vi.mocked(sendSpans).mock.calls[0][0];
		const [step] = stepSpansOf(spans);
		expect(step.attributes).toEqual(
			expect.objectContaining({
				[ATTR_CODE_FILE_PATH]: SPEC_FILE,
				[ATTR_CODE_LINE_NUMBER]: 33,
				[ATTR_CODE_COLUMN_NUMBER]: 18,
				[ATTR_CONTEXT_STORAGE_STATE]: ".auth/admin.json",
			}),
		);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("context wrapper as the location"),
		);
		warn.mockRestore();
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
				hasDefaultStorageState: true,
				defaultStorageState: { kind: "path", path: ".auth/handoff.json" },
				contexts: [
					{
						storageState: { kind: "path", path: ".auth/custom.json" },
						location: { file: SPEC_FILE, line: 42, column: 22 },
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

	it("matches same-line Create context steps when Playwright reports the await column instead of the call column", async () => {
		const handoff: StorageStateHandoff = {
			hasDefaultStorageState: false,
			contexts: [
				{
					storageState: { kind: "path", path: ".auth/admin.json" },
					// Synchronous `.newContext(` column differs from V8 async `await` column.
					location: { file: SPEC_FILE, line: 18, column: 36 },
				},
			],
		};

		await runReporterTest({
			test: { title: "async await column" },
			result: {
				steps: [
					createContextStep(18, {
						location: {
							file: `${DEFAULT_ROOT_DIR}/${SPEC_FILE}`,
							line: 18,
							column: 22,
						},
					}),
				],
				attachments: [
					retainedTraceAttachment(),
					{
						name: STORAGE_STATE_ATTACHMENT_NAME,
						contentType: "application/json",
						body: Buffer.from(JSON.stringify(handoff)),
					},
				],
			},
		});

		const spans: Span[] = vi.mocked(sendSpans).mock.calls[0][0];
		expect(stepSpansOf(spans)[0].attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/admin.json",
		);
	});

	it("ignores malformed storageState handoff and falls back to project config", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		await runReporterTest({
			projectUse: { storageState: ".auth/fallback.json" },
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
		expect(testSpanOf(spans).attributes[ATTR_CONTEXT_STORAGE_STATE]).toBe(
			".auth/fallback.json",
		);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining(
				`Ignoring invalid ${STORAGE_STATE_ATTACHMENT_NAME}`,
			),
		);
		warn.mockRestore();
	});
});
