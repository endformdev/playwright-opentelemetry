import fs from "node:fs/promises";
import path from "node:path";
import type {
	FullResult,
	Reporter,
	TestCase,
	TestResult,
} from "@playwright/test/reporter";
import { BlobReader, TextWriter, ZipReader } from "@zip.js/zip.js";

const SPEC_FILE = "test-worker-fetch-spans.spec.ts";
const FIXTURE_TRACE_TEST = "test worker fetch fixture trace";
const LIFECYCLE_TEST =
	"attributes fetch call-site, phase, and enclosing step across lifecycle";
const MAIN_TRACE_FILE = "traces/playwright-opentelemetry.json";
const FIXTURE_SPANS_TRACE_FILE = "traces/playwright-fixture-spans.json";

interface Attempt {
	test: TestCase;
	result: TestResult;
}

interface OtlpExport {
	resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }>;
}

interface OtlpSpan {
	spanId: string;
	parentSpanId?: string;
	name: string;
	kind?: number;
	attributes: Array<{ key: string; value: OtlpValue }>;
}

type OtlpValue = {
	stringValue?: string;
	intValue?: number | string;
	doubleValue?: number;
	boolValue?: boolean;
	arrayValue?: { values: Array<{ stringValue: string }> };
};

/**
 * Verifies the emitted trace ZIP for ./test-worker-fetch-spans.spec.ts so
 * call-site location, `playwright.test.phase`, enclosing step parenting,
 * `withSpan` nesting, `withoutFetchCapture` suppression, and `traceparent`
 * spanId consistency are checked end-to-end against real Playwright runs.
 */
export default class TestFetchAttributionReporter implements Reporter {
	private lastAttempts = new Map<string, Attempt>();
	private problems: string[] = [];

	onTestEnd(test: TestCase, result: TestResult): void {
		if (test.location.file.endsWith(SPEC_FILE) && result.status === "passed") {
			this.lastAttempts.set(test.id, { test, result });
		}
	}

	async onEnd(): Promise<{ status?: FullResult["status"] } | undefined> {
		for (const attempt of this.lastAttempts.values()) {
			const traces = await readTraceZip(attempt.test);
			if (!traces?.main) {
				this.problems.push(`${attempt.test.title}: missing trace ZIP`);
				continue;
			}
			const mainSpans = flattenSpans(traces.main);
			const fixtureSpans = traces.fixture ? flattenSpans(traces.fixture) : [];

			// Fetch spans should only be emitted through the reporter, never duplicated.
			const duplicateHttpFixtureSpans = fixtureSpans.filter((span) =>
				span.name.startsWith("HTTP "),
			);
			if (duplicateHttpFixtureSpans.length > 0) {
				this.problems.push(
					`${attempt.test.title}: unexpected HTTP spans in playwright-fixture-spans.json (${duplicateHttpFixtureSpans.length})`,
				);
			}

			if (attempt.test.title === FIXTURE_TRACE_TEST) {
				this.verifyFixtureTraceTest(mainSpans);
			} else if (attempt.test.title === LIFECYCLE_TEST) {
				this.verifyLifecycleTest(attempt.result, mainSpans, fixtureSpans);
			}
		}

		if (this.problems.length === 0) {
			return undefined;
		}
		console.error(
			`Test fetch attribution checks failed:\n${this.problems.join("\n")}`,
		);
		return { status: "failed" };
	}

	printsToStdio(): boolean {
		return false;
	}

	private verifyFixtureTraceTest(mainSpans: OtlpSpan[]): void {
		const fixtureStep = findStep(
			mainSpans,
			'Fixture "fetchedInFixture"',
			"before",
		);
		const fetchSpan = findFetchByPath(mainSpans, "/fixture-fetch");
		if (!fixtureStep || !fetchSpan) {
			this.problems.push(
				`${FIXTURE_TRACE_TEST}: missing expected fixture step or /fixture-fetch span`,
			);
			return;
		}
		const attrs = attributesOf(fetchSpan);
		this.expectEqual(
			`${FIXTURE_TRACE_TEST} /fixture-fetch parentSpanId`,
			fetchSpan.parentSpanId,
			fixtureStep.spanId,
		);
		this.expectEqual(
			`${FIXTURE_TRACE_TEST} /fixture-fetch phase`,
			attrs["playwright.test.phase"],
			"before",
		);
		this.expectLocation(`${FIXTURE_TRACE_TEST} /fixture-fetch`, attrs);
	}

	private verifyLifecycleTest(
		result: TestResult,
		mainSpans: OtlpSpan[],
		fixtureSpans: OtlpSpan[],
	): void {
		const testSpan = mainSpans.find((s) => s.name === "playwright.test");
		const setupFixtureStep = findStep(
			mainSpans,
			'Fixture "lifecycleFixture"',
			"before",
		);
		const beforeEachStep = findStep(mainSpans, "beforeEach hook", "before");
		const bodyStep = findStep(mainSpans, "Body step", undefined);
		const afterEachStep = findStep(mainSpans, "afterEach hook", "after");
		const teardownFixtureStep = findStep(
			mainSpans,
			'Fixture "lifecycleFixture"',
			"after",
		);
		const customBeforeSpan = fixtureSpans.find(
			(s) => s.name === "Custom before span",
		);
		const customBodySpan = fixtureSpans.find(
			(s) => s.name === "Custom body span",
		);

		const annotation = result.annotations.find(
			(a) => a.type === "testFetchReceivedTraceparents",
		)?.description;
		const receivedTraceparents: Record<string, string | undefined> = annotation
			? JSON.parse(annotation)
			: {};

		const expectedCases: Array<{
			path: string;
			parentSpanId: string | undefined;
			phase: "before" | "after" | undefined;
		}> = [
			{
				path: "/setup-fixture",
				parentSpanId: setupFixtureStep?.spanId,
				phase: "before",
			},
			{
				path: "/before-each",
				parentSpanId: beforeEachStep?.spanId,
				phase: "before",
			},
			{
				path: "/with-span-before",
				parentSpanId: customBeforeSpan?.spanId,
				phase: "before",
			},
			{
				path: "/body",
				parentSpanId: testSpan?.spanId,
				phase: undefined,
			},
			{
				path: "/body-step",
				parentSpanId: bodyStep?.spanId,
				phase: undefined,
			},
			{
				path: "/with-span",
				parentSpanId: customBodySpan?.spanId,
				phase: undefined,
			},
			{
				path: "/after-each",
				parentSpanId: afterEachStep?.spanId,
				phase: "after",
			},
			{
				path: "/teardown-fixture",
				parentSpanId: teardownFixtureStep?.spanId,
				phase: "after",
			},
		];

		const seenLines = new Set<number>();
		for (const item of expectedCases) {
			const span = findFetchByPath(mainSpans, item.path);
			if (!span) {
				this.problems.push(`${LIFECYCLE_TEST}: missing span for ${item.path}`);
				continue;
			}
			const attrs = attributesOf(span);
			this.expectEqual(
				`${LIFECYCLE_TEST} ${item.path} parentSpanId`,
				span.parentSpanId,
				item.parentSpanId,
			);
			this.expectEqual(
				`${LIFECYCLE_TEST} ${item.path} phase`,
				attrs["playwright.test.phase"],
				item.phase,
			);
			this.expectLocation(`${LIFECYCLE_TEST} ${item.path}`, attrs);
			const line = attrs["code.line.number"];
			if (typeof line === "number") {
				seenLines.add(line);
			}

			const receivedHeader = receivedTraceparents[item.path];
			const sentSpanId = receivedHeader?.split("-")[2];
			this.expectEqual(
				`${LIFECYCLE_TEST} ${item.path} traceparent spanId`,
				span.spanId,
				sentSpanId,
			);
		}

		if (seenLines.size !== expectedCases.length) {
			this.problems.push(
				`${LIFECYCLE_TEST}: expected ${expectedCases.length} distinct fetch line numbers, got ${seenLines.size}`,
			);
		}

		if (findFetchByPath(mainSpans, "/suppressed")) {
			this.problems.push(
				`${LIFECYCLE_TEST}: /suppressed should not have emitted a fetch span`,
			);
		}
	}

	private expectEqual(label: string, actual: unknown, expected: unknown): void {
		if (actual !== expected) {
			this.problems.push(
				`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
			);
		}
	}

	private expectLocation(label: string, attrs: Record<string, unknown>): void {
		if (attrs["code.file.path"] !== SPEC_FILE) {
			this.problems.push(
				`${label}: expected code.file.path ${SPEC_FILE}, got ${JSON.stringify(attrs["code.file.path"])}`,
			);
		}
		if (
			typeof attrs["code.line.number"] !== "number" ||
			attrs["code.line.number"] <= 0
		) {
			this.problems.push(
				`${label}: expected positive code.line.number, got ${JSON.stringify(attrs["code.line.number"])}`,
			);
		}
		if (
			typeof attrs["code.column.number"] !== "number" ||
			attrs["code.column.number"] <= 0
		) {
			this.problems.push(
				`${label}: expected positive code.column.number, got ${JSON.stringify(attrs["code.column.number"])}`,
			);
		}
	}
}

async function readTraceZip(
	test: TestCase,
): Promise<{ main?: OtlpExport; fixture?: OtlpExport } | undefined> {
	const outputDir = test.parent.project()?.outputDir ?? "";
	const zipPath = path.join(
		outputDir,
		`${path.basename(test.location.file)}:${test.location.line}-${test.id}-pw-otel.zip`,
	);
	const zip = await fs.readFile(zipPath).catch(() => undefined);
	if (!zip) {
		return undefined;
	}
	const reader = new ZipReader(new BlobReader(new Blob([zip])));
	try {
		const entries = await reader.getEntries();
		const readJson = async (name: string): Promise<OtlpExport | undefined> => {
			const entry = entries.find((e) => e.filename === name);
			if (!entry || entry.directory) {
				return undefined;
			}
			return JSON.parse(await entry.getData(new TextWriter()));
		};
		return {
			main: await readJson(MAIN_TRACE_FILE),
			fixture: await readJson(FIXTURE_SPANS_TRACE_FILE),
		};
	} finally {
		await reader.close();
	}
}

function flattenSpans(trace: OtlpExport): OtlpSpan[] {
	return trace.resourceSpans.flatMap((r) =>
		r.scopeSpans.flatMap((s) => s.spans),
	);
}

function findStep(
	spans: OtlpSpan[],
	title: string,
	phase: "before" | "after" | undefined,
): OtlpSpan | undefined {
	return spans.find((span) => {
		if (span.name !== "playwright.test.step") return false;
		const attrs = attributesOf(span);
		return (
			attrs["test.step.title"] === title &&
			attrs["playwright.test.phase"] === phase
		);
	});
}

function findFetchByPath(
	spans: OtlpSpan[],
	urlPath: string,
): OtlpSpan | undefined {
	return spans.find(
		(span) =>
			span.name.startsWith("HTTP ") &&
			attributesOf(span)["url.path"] === urlPath,
	);
}

function attributesOf(span: OtlpSpan): Record<string, unknown> {
	return Object.fromEntries(
		span.attributes.map(({ key, value }) => [
			key,
			value.stringValue ??
				(value.intValue === undefined ? undefined : Number(value.intValue)) ??
				value.doubleValue ??
				value.boolValue ??
				value.arrayValue?.values.map((item) => item.stringValue),
		]),
	);
}
