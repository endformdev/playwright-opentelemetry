import fs from "node:fs/promises";
import path from "node:path";
import type {
	FullResult,
	Reporter,
	TestCase,
	TestResult,
} from "@playwright/test/reporter";
import { BlobReader, TextWriter, ZipReader } from "@zip.js/zip.js";

const SETUP_SPEC_FILE = "test-metadata.setup.spec.ts";
const SPEC_FILE = "test-metadata.spec.ts";
const TRACE_FILE = "traces/playwright-opentelemetry.json";

interface Attempt {
	test: TestCase;
	result: TestResult;
}

interface ExpectedMetadata {
	projectName: string;
	projectDependencies?: string[];
	tags?: string[];
	annotations?: string[];
}

const EXPECTED_BY_TITLE: Record<string, ExpectedMetadata> = {
	"metadata setup prerequisite": {
		projectName: "metadata-setup",
	},
	"emits project, tag, and annotation metadata @inline": {
		projectName: "metadata-dependent",
		projectDependencies: ["metadata-setup"],
		tags: ["@billing", "@shared", "@inline", "@smoke"],
		annotations: [
			"epic: subscriptions",
			"issue: https://example.com/issues/42",
			"slow",
			"owner: payments",
			"flag",
		],
	},
	"omits empty tags and user annotations": {
		projectName: "metadata-dependent",
		projectDependencies: ["metadata-setup"],
	},
};

/**
 * Checks that the root `playwright.test` spans written for
 * ./test-metadata.setup.spec.ts and ./test-metadata.spec.ts carry the expected
 * project, tag, and user annotation attributes.
 */
export default class TestMetadataReporter implements Reporter {
	private lastAttempts = new Map<string, Attempt>();
	private problems: string[] = [];

	onTestEnd(test: TestCase, result: TestResult): void {
		if (
			test.location.file.endsWith(SETUP_SPEC_FILE) ||
			test.location.file.endsWith(SPEC_FILE)
		) {
			this.lastAttempts.set(test.id, { test, result });
		}
	}

	async onEnd(): Promise<{ status?: FullResult["status"] } | undefined> {
		for (const attempt of this.lastAttempts.values()) {
			const expected = EXPECTED_BY_TITLE[attempt.test.title];
			if (!expected) {
				this.problems.push(
					`Unexpected test in metadata specs: ${attempt.test.title}`,
				);
				continue;
			}

			const hasTraceIdAnnotation = attempt.result.annotations.some(
				(annotation) =>
					annotation.type === "playwrightOpentelemetryTraceId" &&
					typeof annotation.description === "string" &&
					/^[0-9a-f]{32}$/.test(annotation.description),
			);
			if (!hasTraceIdAnnotation) {
				this.problems.push(
					`${attempt.test.title}: missing playwrightOpentelemetryTraceId on result.annotations`,
				);
			}

			const trace = await readTrace(attempt.test);
			if (!trace) {
				this.problems.push(`${attempt.test.title}: no trace ZIP`);
				continue;
			}

			const testSpan = trace.resourceSpans
				.flatMap((resource) =>
					resource.scopeSpans.flatMap((scope) => scope.spans),
				)
				.find((span) => span.name === "playwright.test");
			if (!testSpan) {
				this.problems.push(
					`${attempt.test.title}: missing playwright.test span`,
				);
				continue;
			}

			const attributes = attributesOf(testSpan);
			this.checkAttribute(
				attempt.test.title,
				"playwright.project.name",
				attributes["playwright.project.name"],
				expected.projectName,
			);
			this.checkAttribute(
				attempt.test.title,
				"playwright.project.dependencies",
				attributes["playwright.project.dependencies"],
				expected.projectDependencies,
			);
			this.checkAttribute(
				attempt.test.title,
				"playwright.test.tags",
				attributes["playwright.test.tags"],
				expected.tags,
			);
			this.checkAttribute(
				attempt.test.title,
				"playwright.test.annotations",
				attributes["playwright.test.annotations"],
				expected.annotations,
			);
		}

		if (this.problems.length === 0) {
			return undefined;
		}
		console.error(
			`The test spans don't hold the expected metadata attributes:\n${this.problems.join("\n")}`,
		);
		return { status: "failed" };
	}

	printsToStdio(): boolean {
		return false;
	}

	private checkAttribute(
		title: string,
		key: string,
		actual: unknown,
		expected: unknown,
	): void {
		if (JSON.stringify(actual) !== JSON.stringify(expected)) {
			this.problems.push(
				`${title}: ${key} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
			);
		}
	}
}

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
