import fs from "node:fs/promises";
import path from "node:path";
import type {
	FullResult,
	Reporter,
	TestCase,
	TestResult,
	TestStep,
} from "@playwright/test/reporter";
import { BlobReader, TextWriter, ZipReader } from "@zip.js/zip.js";
import {
	STEP_ATTRIBUTION_ATTACHMENT_NAME,
	type StepAttributionHandoff,
} from "../src/shared/step-attribution";

const SPEC_FILE = "step-attribution.spec.ts";
const TEST_SPANS_FILE = "traces/playwright-opentelemetry.json";
const FIXTURE_SPANS_FILE = "traces/playwright-fixture-spans.json";

interface Attempt {
	test: TestCase;
	result: TestResult;
}

interface OtlpExport {
	resourceSpans: Array<{
		resource?: { attributes?: Array<{ key: string; value: OtlpValue }> };
		scopeSpans: Array<{ spans: OtlpSpan[] }>;
	}>;
}

interface OtlpSpan {
	spanId: string;
	parentSpanId?: string;
	name: string;
	attributes: Array<{ key: string; value: OtlpValue }>;
}

type OtlpValue = {
	stringValue?: string;
	intValue?: number | string;
	doubleValue?: number;
	boolValue?: boolean;
	arrayValue?: { values: Array<{ stringValue: string }> };
};

interface ParsedSpan {
	name: string;
	attributes: Record<string, unknown>;
}

/**
 * Verifies the `browser.context.id` and `browser.page.id` attributes written
 * to OTLP trace ZIPs for `./step-attribution.spec.ts`, and ensures Playwright's
 * own `Create context` step locations still point at the spec file.
 */
export default class StepAttributionReporter implements Reporter {
	private attempts = new Map<string, Attempt>();
	private problems: string[] = [];

	onTestEnd(test: TestCase, result: TestResult): void {
		if (!test.location.file.endsWith(SPEC_FILE)) {
			return;
		}
		this.attempts.set(test.id, { test, result });
	}

	async onEnd(): Promise<{ status?: FullResult["status"] } | undefined> {
		for (const attempt of this.attempts.values()) {
			if (attempt.result.status !== "passed") {
				continue;
			}
			const trace = await readTraceSpans(attempt.test);
			if (!trace) {
				this.problems.push(`${attempt.test.title}: missing trace ZIP`);
				continue;
			}
			this.verifyAttempt(attempt, trace);
		}

		if (this.problems.length === 0) {
			return undefined;
		}
		console.error(
			`Step attribution verification failed:\n${this.problems.join("\n")}`,
		);
		return { status: "failed" };
	}

	printsToStdio(): boolean {
		return false;
	}

	private verifyAttempt(
		attempt: Attempt,
		trace: { testSpans: ParsedSpan[]; fixtureSpans: ParsedSpan[] },
	): void {
		const { title } = attempt.test;
		const assert = (condition: boolean, message: string) => {
			if (!condition) {
				this.problems.push(`${title}: ${message}`);
			}
		};

		// Playwright's own reported Create context steps in the test body must
		// point at the spec file, never at the invisible node: wrapper.
		for (const step of flattenSteps(attempt.result.steps)) {
			if (step.title === "Create context" && step.location) {
				assert(
					step.location.file.endsWith(SPEC_FILE),
					`Create context step located in ${step.location.file}`,
				);
			}
		}

		const steps = trace.testSpans.filter(
			(span) => span.name === "playwright.test.step",
		);
		const browserSpans = trace.fixtureSpans;

		if (title === "single context multi-tab and popup attribution") {
			this.verifySingleContext(steps, browserSpans, assert);
		} else if (title === "multi-context two actors attribution") {
			this.verifyMultiContext(steps, browserSpans, assert);
		} else if (
			title ===
			"concurrent actors through a shared helper keep their own context and page"
		) {
			this.verifyConcurrentActors(steps, assert);
		} else if (
			title ===
			"browser.newPage and helper/multi-line/deferred browser.newContext patterns"
		) {
			this.verifyNewContextPatterns(steps, assert);
		} else if (
			title ===
			"attributes spans and steps via attached fixture data without screenshots"
		) {
			const attachment = attempt.result.attachments.find(
				(item) => item.name === STEP_ATTRIBUTION_ATTACHMENT_NAME,
			);
			assert(
				Boolean(attachment?.body),
				`expected ${STEP_ATTRIBUTION_ATTACHMENT_NAME} attachment`,
			);
			if (attachment?.body) {
				const parsed = JSON.parse(
					attachment.body.toString("utf-8"),
				) as StepAttributionHandoff;
				const leakedNoise = parsed.calls.filter(
					(call) =>
						call.type === "Route" ||
						call.method === "setNetworkInterceptionPatterns",
				);
				assert(
					leakedNoise.length === 0,
					`expected no leaked Route/route-install entries in handoff, found ${JSON.stringify(leakedNoise)}`,
				);
			}
			this.verifyMultiContext(steps, browserSpans, assert);
		}
	}

	private verifySingleContext(
		steps: ParsedSpan[],
		browserSpans: ParsedSpan[],
		assert: (condition: boolean, message: string) => void,
	): void {
		const findStep = (predicate: (span: ParsedSpan) => boolean) =>
			steps.find(predicate);

		const beforeContextFixture = findStep(
			(s) =>
				s.attributes["test.step.name"] === 'Before Hooks > Fixture "context"',
		);
		const createDefaultContext = findStep(
			(s) =>
				s.attributes["test.step.name"] ===
				'Before Hooks > Fixture "context" > Create context',
		);
		const createDefaultPage = findStep(
			(s) =>
				s.attributes["test.step.name"] ===
				'Before Hooks > Fixture "page" > Create page',
		);
		const createTab2 = findStep(
			(s) => s.attributes["test.step.name"] === "Create page",
		);
		const afterContextFixture = findStep(
			(s) =>
				s.attributes["test.step.name"] === 'After Hooks > Fixture "context"',
		);
		const closeDefaultContext = findStep(
			(s) =>
				s.attributes["test.step.name"] ===
				'After Hooks > Fixture "context" > Close context',
		);

		assert(
			beforeContextFixture?.attributes["browser.context.id"] === "ctx-0",
			`expected Before Hooks Fixture "context" to have ctx-0, got ${String(beforeContextFixture?.attributes["browser.context.id"])}`,
		);
		assert(
			createDefaultContext?.attributes["browser.context.id"] === "ctx-0",
			`expected default Create context to have ctx-0, got ${String(createDefaultContext?.attributes["browser.context.id"])}`,
		);
		assert(
			createDefaultPage?.attributes["browser.context.id"] === "ctx-0" &&
				createDefaultPage?.attributes["browser.page.id"] === "page-0",
			`expected default Create page to have ctx-0/page-0, got ${JSON.stringify(createDefaultPage?.attributes)}`,
		);
		assert(
			createTab2?.attributes["browser.context.id"] === "ctx-0" &&
				createTab2?.attributes["browser.page.id"] === "page-1",
			`expected tab2 Create page to have ctx-0/page-1, got ${JSON.stringify(createTab2?.attributes)}`,
		);
		assert(
			afterContextFixture?.attributes["browser.context.id"] === "ctx-0",
			`expected After Hooks Fixture "context" to have ctx-0, got ${String(afterContextFixture?.attributes["browser.context.id"])}`,
		);
		assert(
			closeDefaultContext?.attributes["browser.context.id"] === "ctx-0",
			`expected default Close context to have ctx-0, got ${String(closeDefaultContext?.attributes["browser.context.id"])}`,
		);

		const expectTexts = steps.filter(
			(s) => s.attributes["test.step.title"] === 'Expect "toHaveText"',
		);
		assert(
			expectTexts.length === 3,
			`expected 3 Expect "toHaveText" steps, got ${expectTexts.length}`,
		);
		assert(
			JSON.stringify(
				expectTexts.map((s) => [
					s.attributes["browser.context.id"],
					s.attributes["browser.page.id"],
				]),
			) ===
				JSON.stringify([
					["ctx-0", "page-0"],
					["ctx-0", "page-1"],
					["ctx-0", "page-2"],
				]),
			`unexpected expect attribution: ${JSON.stringify(expectTexts.map((s) => [s.attributes["browser.context.id"], s.attributes["browser.page.id"]]))}`,
		);

		const expectedBrowserSpans: Array<[string, string, string, string]> = [
			["browser.page", "/single-main", "ctx-0", "page-0"],
			["HTTP GET", "/single-main", "ctx-0", "page-0"],
			["browser.page", "/single-tab-2", "ctx-0", "page-1"],
			["browser.route", "/single-tab-2/details", "ctx-0", "page-1"],
			["HTTP GET", "/api/tab-2", "ctx-0", "page-1"],
			["browser.page", "/single-popup", "ctx-0", "page-2"],
			["HTTP GET", "/single-popup", "ctx-0", "page-2"],
			["HTTP GET", "/api/popup", "ctx-0", "page-2"],
		];
		for (const [spanName, urlPath, ctxId, pageId] of expectedBrowserSpans) {
			const match = browserSpans.find(
				(s) => s.name === spanName && s.attributes["url.path"] === urlPath,
			);
			assert(
				match?.attributes["browser.context.id"] === ctxId &&
					match?.attributes["browser.page.id"] === pageId,
				`expected ${spanName} ${urlPath} to have ${ctxId}/${pageId}, got ${JSON.stringify(match?.attributes)}`,
			);
		}
	}

	private verifyMultiContext(
		steps: ParsedSpan[],
		browserSpans: ParsedSpan[],
		assert: (condition: boolean, message: string) => void,
	): void {
		const createContexts = steps.filter(
			(s) => s.attributes["test.step.title"] === "Create context",
		);
		assert(
			JSON.stringify(
				createContexts.map((s) => s.attributes["browser.context.id"]),
			) === JSON.stringify(["ctx-0", "ctx-1"]),
			`expected Create context steps to have [ctx-0, ctx-1], got ${JSON.stringify(createContexts.map((s) => s.attributes["browser.context.id"]))}`,
		);

		const createPages = steps.filter(
			(s) => s.attributes["test.step.title"] === "Create page",
		);
		assert(
			JSON.stringify(
				createPages.map((s) => [
					s.attributes["browser.context.id"],
					s.attributes["browser.page.id"],
				]),
			) ===
				JSON.stringify([
					["ctx-0", "page-0"],
					["ctx-1", "page-1"],
				]),
			`expected Create page steps to have ctx-0/page-0 and ctx-1/page-1, got ${JSON.stringify(createPages.map((s) => [s.attributes["browser.context.id"], s.attributes["browser.page.id"]]))}`,
		);

		const clicks = steps.filter(
			(s) => s.attributes["test.step.title"] === "Click",
		);
		assert(
			JSON.stringify(
				clicks.map((s) => [
					s.attributes["browser.context.id"],
					s.attributes["browser.page.id"],
				]),
			) ===
				JSON.stringify([
					["ctx-0", "page-0"],
					["ctx-1", "page-1"],
				]),
			`expected shared helper Click steps to have ctx-0/page-0 and ctx-1/page-1, got ${JSON.stringify(clicks.map((s) => [s.attributes["browser.context.id"], s.attributes["browser.page.id"]]))}`,
		);

		const expectTexts = steps.filter(
			(s) => s.attributes["test.step.title"] === 'Expect "toHaveText"',
		);
		assert(
			JSON.stringify(
				expectTexts.map((s) => [
					s.attributes["browser.context.id"],
					s.attributes["browser.page.id"],
				]),
			) ===
				JSON.stringify([
					["ctx-0", "page-0"],
					["ctx-1", "page-1"],
				]),
			`expected shared helper Expect "toHaveText" steps to have ctx-0/page-0 and ctx-1/page-1`,
		);

		const closeContexts = steps.filter(
			(s) => s.attributes["test.step.title"] === "Close context",
		);
		assert(
			JSON.stringify(
				closeContexts.map((s) => s.attributes["browser.context.id"]),
			) === JSON.stringify(["ctx-1", "ctx-0"]),
			`expected Close context steps to have [ctx-1, ctx-0], got ${JSON.stringify(closeContexts.map((s) => s.attributes["browser.context.id"]))}`,
		);

		const contextApiRequests = steps.filter(
			(s) =>
				s.attributes["test.step.title"] === "GET" &&
				s.attributes["playwright.request.api"] === true,
		);
		assert(
			JSON.stringify(
				contextApiRequests.map((s) => [
					s.attributes["url.path"],
					s.attributes["browser.context.id"],
					s.attributes["browser.page.id"],
				]),
			) ===
				JSON.stringify([
					["/api/owner-req", "ctx-0", undefined],
					["/api/member-req", "ctx-1", undefined],
				]),
			`expected context.request / page.request GET steps to have ctx-0 and ctx-1 without page.id, got ${JSON.stringify(contextApiRequests.map((s) => [s.attributes["url.path"], s.attributes["browser.context.id"], s.attributes["browser.page.id"]]))}`,
		);

		const pureJsExpect = steps.find(
			(s) => s.attributes["test.step.title"] === 'Expect "toBe"',
		);
		assert(
			pureJsExpect !== undefined,
			`expected pure JS Expect "toBe" step to exist`,
		);
		assert(
			pureJsExpect?.attributes["browser.context.id"] === undefined &&
				pureJsExpect?.attributes["browser.page.id"] === undefined,
			`pure JS Expect "toBe" should not have browser attribution`,
		);

		const expectedBrowserSpans: Array<[string, string, string, string]> = [
			["browser.page", "/owner", "ctx-0", "page-0"],
			["HTTP GET", "/owner", "ctx-0", "page-0"],
			["HTTP GET", "/api/owner", "ctx-0", "page-0"],
			["browser.page", "/member", "ctx-1", "page-1"],
			["HTTP GET", "/member", "ctx-1", "page-1"],
			["HTTP GET", "/api/member", "ctx-1", "page-1"],
		];
		for (const [spanName, urlPath, ctxId, pageId] of expectedBrowserSpans) {
			const match = browserSpans.find(
				(s) => s.name === spanName && s.attributes["url.path"] === urlPath,
			);
			assert(
				match?.attributes["browser.context.id"] === ctxId &&
					match?.attributes["browser.page.id"] === pageId,
				`expected ${spanName} ${urlPath} to have ${ctxId}/${pageId}, got ${JSON.stringify(match?.attributes)}`,
			);
		}
	}

	private verifyConcurrentActors(
		steps: ParsedSpan[],
		assert: (condition: boolean, message: string) => void,
	): void {
		const byName = new Map(
			steps.map((s) => [
				s.attributes["test.step.name"],
				[s.attributes["browser.context.id"], s.attributes["browser.page.id"]],
			]),
		);

		assert(
			JSON.stringify(byName.get("Owner acts > Click")) ===
				JSON.stringify(["ctx-0", "page-0"]),
			`expected Owner acts > Click to have ctx-0/page-0, got ${JSON.stringify(byName.get("Owner acts > Click"))}`,
		);
		assert(
			JSON.stringify(byName.get('Owner acts > Expect "toHaveText"')) ===
				JSON.stringify(["ctx-0", "page-0"]),
			`expected Owner acts > Expect "toHaveText" to have ctx-0/page-0, got ${JSON.stringify(byName.get('Owner acts > Expect "toHaveText"'))}`,
		);
		assert(
			JSON.stringify(byName.get("Member acts > Click")) ===
				JSON.stringify(["ctx-1", "page-1"]),
			`expected Member acts > Click to have ctx-1/page-1, got ${JSON.stringify(byName.get("Member acts > Click"))}`,
		);
		assert(
			JSON.stringify(byName.get('Member acts > Expect "toHaveText"')) ===
				JSON.stringify(["ctx-1", "page-1"]),
			`expected Member acts > Expect "toHaveText" to have ctx-1/page-1, got ${JSON.stringify(byName.get('Member acts > Expect "toHaveText"'))}`,
		);
	}

	private verifyNewContextPatterns(
		steps: ParsedSpan[],
		assert: (condition: boolean, message: string) => void,
	): void {
		const createContexts = steps.filter(
			(s) => s.attributes["test.step.title"] === "Create context",
		);
		const ctxIds = createContexts.map(
			(s) => s.attributes["browser.context.id"],
		);
		assert(
			createContexts.length === 5 &&
				ctxIds.every((id) => typeof id === "string" && id.startsWith("ctx-")) &&
				new Set(ctxIds).size === 5,
			`expected 5 distinct Create context ids (arrow, async, 2 parallel, deferred), got ${JSON.stringify(ctxIds)}`,
		);

		const createPage = steps.find(
			(s) => s.attributes["test.step.title"] === "Create page",
		);
		assert(
			createPage?.attributes["browser.context.id"] === "ctx-5" &&
				createPage?.attributes["browser.page.id"] === "page-0",
			`expected browser.newPage() Create page to have ctx-5/page-0, got ${JSON.stringify(createPage?.attributes)}`,
		);

		const navigate = steps.find(
			(s) => s.attributes["test.step.title"] === "Navigate",
		);
		assert(
			navigate?.attributes["browser.context.id"] === "ctx-5" &&
				navigate?.attributes["browser.page.id"] === "page-0",
			`expected browser.newPage() Navigate to have ctx-5/page-0, got ${JSON.stringify(navigate?.attributes)}`,
		);
	}
}

async function readTraceSpans(
	test: TestCase,
): Promise<
	{ testSpans: ParsedSpan[]; fixtureSpans: ParsedSpan[] } | undefined
> {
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
		const readSpans = async (filename: string): Promise<ParsedSpan[]> => {
			const entry = entries.find((item) => item.filename === filename);
			if (!entry || entry.directory) {
				return [];
			}
			const parsed = JSON.parse(
				await entry.getData(new TextWriter()),
			) as OtlpExport;
			return parsed.resourceSpans.flatMap((resource) =>
				resource.scopeSpans.flatMap((scope) =>
					scope.spans.map((span) => ({
						name: span.name,
						attributes: attributesOf(span),
					})),
				),
			);
		};
		return {
			testSpans: await readSpans(TEST_SPANS_FILE),
			fixtureSpans: await readSpans(FIXTURE_SPANS_FILE),
		};
	} finally {
		await reader.close();
	}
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

function flattenSteps(steps: TestStep[]): TestStep[] {
	return steps.flatMap((step) => [step, ...flattenSteps(step.steps)]);
}
