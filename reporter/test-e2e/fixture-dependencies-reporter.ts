import fs from "node:fs/promises";
import path from "node:path";
import type {
	FullResult,
	Reporter,
	TestCase,
	TestResult,
} from "@playwright/test/reporter";
import { BlobReader, TextWriter, ZipReader } from "@zip.js/zip.js";

const SPEC_FILE = "fixture-dependencies.spec.ts";
const TRACE_FILE = "traces/playwright-opentelemetry.json";

const INTERNAL_FIXTURE_NAMES = new Set([
	"playwrightOpentelemetry",
	"_playwrightOpentelemetryReporterCheck",
	"_playwrightOpentelemetryApiRequests",
	"_playwrightOpentelemetryNewContexts",
	"_playwrightOpentelemetryLiveContexts",
	"testTraceInfo",
	"testTraceContext",
	"browserPageTracker",
	"browserContextCapture",
	"screencastCapture",
	"_browserOptions",
	"_reuseContext",
]);

interface OtlpExport {
	resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }>;
}

interface OtlpSpan {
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

/**
 * Verifies the OTLP fixture dependency and worker precondition attributes
 * written by `playwright-opentelemetry` for `./fixture-dependencies.spec.ts`.
 */
export default class FixtureDependenciesReporter implements Reporter {
	private lastAttempts = new Map<string, TestCase>();
	private problems: string[] = [];

	onTestEnd(test: TestCase, _result: TestResult): void {
		if (test.location.file.endsWith(SPEC_FILE)) {
			this.lastAttempts.set(test.id, test);
		}
	}

	async onEnd(): Promise<{ status?: FullResult["status"] } | undefined> {
		for (const test of this.lastAttempts.values()) {
			const trace = await readTrace(test);
			if (!trace) {
				this.problems.push(`${test.title}: no trace ZIP`);
				continue;
			}
			this.verify(test, trace);
		}

		if (this.problems.length === 0) {
			return undefined;
		}
		console.error(
			`Fixture dependency OTLP assertions failed:\n${this.problems.join("\n")}`,
		);
		return { status: "failed" };
	}

	printsToStdio(): boolean {
		return false;
	}

	private verify(test: TestCase, trace: OtlpExport): void {
		const spans = trace.resourceSpans.flatMap((resource) =>
			resource.scopeSpans.flatMap((scope) => scope.spans),
		);
		const testSpan = spans.find((span) => span.name === "playwright.test");
		if (!testSpan) {
			this.problems.push(`${test.title}: missing playwright.test span`);
			return;
		}

		const attrs = attributesOf(testSpan);
		const fixtures = attrs["playwright.test.fixtures"] as string[] | undefined;
		const reusedFixtures = attrs["playwright.worker.reused_fixtures"] as
			| string[]
			| undefined;
		const reusedBeforeAll = attrs["playwright.worker.reused_before_all"] as
			| string[]
			| undefined;
		const workerTestIndex = attrs["playwright.worker.test_index"] as
			| number
			| undefined;

		// Never leak playwright-opentelemetry or Playwright internal fixtures
		for (const listName of [
			"playwright.test.fixtures",
			"playwright.worker.reused_fixtures",
		]) {
			const list = attrs[listName];
			if (Array.isArray(list)) {
				for (const item of list) {
					if (INTERNAL_FIXTURE_NAMES.has(String(item))) {
						this.problems.push(
							`${test.title}: leaked internal fixture "${item}" in ${listName}`,
						);
					}
				}
			}
		}

		const beforeHookFixtureSteps = spans
			.filter((span) => span.name === "playwright.test.step")
			.map((span) => attributesOf(span))
			.filter(
				(stepAttrs) =>
					stepAttrs["playwright.test.phase"] === "before" &&
					stepAttrs["test.step.category"] === "fixture",
			)
			.map((stepAttrs) => String(stepAttrs["test.step.title"]));

		switch (test.title) {
			case "reports declared test fixtures and filters internal fixtures":
				this.assertEqual(test.title, "fixtures", fixtures, [
					"customGreeting",
					"userProfile",
				]);
				this.assertEqual(test.title, "workerTestIndex", workerTestIndex, 0);
				this.assertEqual(
					test.title,
					"reusedFixtures",
					reusedFixtures,
					undefined,
				);
				this.assertEqual(
					test.title,
					"reusedBeforeAll",
					reusedBeforeAll,
					undefined,
				);
				break;

			case "option and boxed test 1":
				this.assertEqual(test.title, "fixtures", fixtures, [
					"featureFlag",
					"boxedHelper",
					"boxedWorkerSeed",
				]);
				this.assertEqual(test.title, "workerTestIndex", workerTestIndex, 1);
				this.assertEqual(
					test.title,
					"reusedFixtures",
					reusedFixtures,
					undefined,
				);
				this.assertExcludes(
					test.title,
					"beforeHookFixtureSteps",
					beforeHookFixtureSteps,
					[
						'Fixture "featureFlag"',
						'Fixture "boxedHelper"',
						'Fixture "boxedWorkerSeed"',
					],
				);
				break;

			case "option and boxed test 2":
				this.assertEqual(test.title, "fixtures", fixtures, [
					"featureFlag",
					"boxedHelper",
					"boxedWorkerSeed",
				]);
				this.assertEqual(test.title, "workerTestIndex", workerTestIndex, 2);
				this.assertEqual(test.title, "reusedFixtures", reusedFixtures, [
					"boxedWorkerSeed",
				]);
				break;

			case "worker reuse test 1 initializes worker fixtures and runs beforeAll":
				this.assertEqual(test.title, "fixtures", fixtures, ["ownerPage"]);
				this.assertEqual(test.title, "workerTestIndex", workerTestIndex, 3);
				this.assertEqual(test.title, "reusedFixtures", reusedFixtures, [
					"boxedWorkerSeed",
				]);
				this.assertEqual(
					test.title,
					"reusedBeforeAll",
					reusedBeforeAll,
					undefined,
				);
				this.assertIncludes(
					test.title,
					"beforeHookFixtureSteps",
					beforeHookFixtureSteps,
					['Fixture "seededOrg"', 'Fixture "ownerAuth"'],
				);
				break;

			case "worker reuse test 2 reuses worker fixtures and beforeAll":
				this.assertEqual(test.title, "fixtures", fixtures, [
					"ownerPage",
					"seededOrg",
				]);
				this.assertEqual(test.title, "workerTestIndex", workerTestIndex, 4);
				this.assertIncludes(test.title, "reusedFixtures", reusedFixtures, [
					"boxedWorkerSeed",
					"seededOrg",
					"ownerAuth",
					"browser",
				]);
				this.assertEqual(test.title, "reusedBeforeAll", reusedBeforeAll, [
					"seed workspace",
				]);
				this.assertExcludes(
					test.title,
					"beforeHookFixtureSteps",
					beforeHookFixtureSteps,
					['Fixture "seededOrg"', 'Fixture "ownerAuth"', 'Fixture "browser"'],
				);
				break;

			case "worker reuse test 3 initializes an additional worker fixture":
				this.assertEqual(test.title, "fixtures", fixtures, [
					"ownerPage",
					"billingAccount",
				]);
				this.assertEqual(test.title, "workerTestIndex", workerTestIndex, 5);
				this.assertIncludes(test.title, "reusedFixtures", reusedFixtures, [
					"boxedWorkerSeed",
					"seededOrg",
					"ownerAuth",
					"browser",
				]);
				this.assertExcludes(test.title, "reusedFixtures", reusedFixtures, [
					"billingAccount",
				]);
				this.assertEqual(test.title, "reusedBeforeAll", reusedBeforeAll, [
					"seed workspace",
				]);
				break;

			case "worker reuse test 4 keeps worker fixtures but drops exited beforeAll":
				this.assertEqual(test.title, "fixtures", fixtures, ["ownerPage"]);
				this.assertEqual(test.title, "workerTestIndex", workerTestIndex, 6);
				this.assertIncludes(test.title, "reusedFixtures", reusedFixtures, [
					"boxedWorkerSeed",
					"seededOrg",
					"ownerAuth",
					"browser",
					"billingAccount",
				]);
				this.assertEqual(
					test.title,
					"reusedBeforeAll",
					reusedBeforeAll,
					undefined,
				);
				break;

			case "attached handoff test preserves declared and reused fixtures":
				this.assertEqual(test.title, "fixtures", fixtures, [
					"seededOrg",
					"ownerPage",
				]);
				this.assertEqual(test.title, "workerTestIndex", workerTestIndex, 7);
				this.assertIncludes(test.title, "reusedFixtures", reusedFixtures, [
					"boxedWorkerSeed",
					"seededOrg",
					"ownerAuth",
					"browser",
					"billingAccount",
				]);
				this.assertEqual(
					test.title,
					"reusedBeforeAll",
					reusedBeforeAll,
					undefined,
				);
				break;

			default:
				this.problems.push(`Unexpected test title: "${test.title}"`);
		}
	}

	private assertEqual(
		testTitle: string,
		label: string,
		actual: unknown,
		expected: unknown,
	): void {
		if (JSON.stringify(actual) !== JSON.stringify(expected)) {
			this.problems.push(
				`${testTitle}: expected ${label} = ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
			);
		}
	}

	private assertIncludes(
		testTitle: string,
		label: string,
		actual: string[] | undefined,
		expectedItems: string[],
	): void {
		for (const item of expectedItems) {
			if (!actual?.includes(item)) {
				this.problems.push(
					`${testTitle}: expected ${label} (${JSON.stringify(actual)}) to include ${JSON.stringify(item)}`,
				);
			}
		}
	}

	private assertExcludes(
		testTitle: string,
		label: string,
		actual: string[] | undefined,
		forbiddenItems: string[],
	): void {
		for (const item of forbiddenItems) {
			if (actual?.includes(item)) {
				this.problems.push(
					`${testTitle}: expected ${label} (${JSON.stringify(actual)}) NOT to include ${JSON.stringify(item)}`,
				);
			}
		}
	}
}

async function readTrace(test: TestCase): Promise<OtlpExport | undefined> {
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
		const entry = (await reader.getEntries()).find(
			(entry) => entry.filename === TRACE_FILE,
		);
		if (!entry || entry.directory) {
			return undefined;
		}
		return JSON.parse(await entry.getData(new TextWriter()));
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
