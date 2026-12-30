import fs from "node:fs/promises";
import path from "node:path";
import type {
	FullResult,
	Reporter,
	TestCase,
	TestResult,
} from "@playwright/test/reporter";
import { BlobReader, TextWriter, ZipReader } from "@zip.js/zip.js";

const SPEC_FILES = new Set([
	"storage-state.spec.ts",
	"storage-state-project.spec.ts",
]);
const TRACE_FILE = "traces/playwright-opentelemetry.json";

const ATTR_STORAGE_STATE = "playwright.context.storage_state";
const ATTR_COOKIE_COUNT = "playwright.context.storage_state.cookie_count";
const ATTR_ORIGINS = "playwright.context.storage_state.origins";

const FORBIDDEN_SENTINELS = [
	"project_session",
	"project-cookie-sentinel",
	"project_token",
	"project-ls-sentinel",
	"override_session",
	"override-cookie-sentinel",
	"override_token",
	"override-ls-sentinel",
	"inline_session",
	"inline-cookie-sentinel",
	"inline_token",
	"inline-ls-sentinel",
	"custom_session",
	"custom-cookie-sentinel",
	"custom_prefs",
	"custom-prefs-sentinel",
	"custom_token",
	"custom-ls-sentinel",
];

interface ExpectedStorageStateAttrs {
	state?: string;
	cookieCount?: number;
	origins?: string[];
}

interface ExpectedTestTrace {
	testSpan: ExpectedStorageStateAttrs;
	/** Expected attributes for each `Create context` step in trace order. */
	createContextSteps: ExpectedStorageStateAttrs[];
	/** Expected spec file for custom `Create context` steps outside hooks. */
	customStepFile?: string;
}

const EXPECTATIONS: Record<string, ExpectedTestTrace> = {
	"anonymous test has no storageState attributes": {
		testSpan: {},
		createContextSteps: [{}],
	},
	"test.use file path storageState": {
		testSpan: { state: "fixtures/override-auth.json" },
		createContextSteps: [{ state: "fixtures/override-auth.json" }],
	},
	"test.use inline storageState": {
		testSpan: {
			state: "inline",
			cookieCount: 1,
			origins: ["http://inline.example.test"],
		},
		createContextSteps: [
			{
				state: "inline",
				cookieCount: 1,
				origins: ["http://inline.example.test"],
			},
		],
	},
	"custom browser.newContext storageState variants": {
		testSpan: {},
		createContextSteps: [
			{ state: "fixtures/override-auth.json" },
			{
				state: "inline",
				cookieCount: 2,
				origins: ["http://custom.example.test"],
			},
			{ state: "empty" },
			{},
		],
		customStepFile: "storage-state.spec.ts",
	},
	"inherits project-level storageState": {
		testSpan: { state: "fixtures/project-auth.json" },
		createContextSteps: [{ state: "fixtures/project-auth.json" }],
	},
	"opts out of project storageState with empty reset": {
		testSpan: { state: "empty" },
		createContextSteps: [{ state: "empty" }],
	},
	"overrides project storageState with file path": {
		testSpan: { state: "fixtures/override-auth.json" },
		createContextSteps: [{ state: "fixtures/override-auth.json" }],
	},
	"browser.newContext inside project-authenticated test": {
		testSpan: { state: "fixtures/project-auth.json" },
		createContextSteps: [
			{ state: "fixtures/project-auth.json" },
			{ state: "fixtures/override-auth.json" },
			{ state: "empty" },
			{},
		],
		customStepFile: "storage-state-project.spec.ts",
	},
};

/**
 * Verifies the OTLP trace ZIPs written for `./storage-state.spec.ts` and
 * `./storage-state-project.spec.ts`: sanitized attributes on `playwright.test`
 * and `Create context` step spans, preserved step locations, and zero secret
 * leakage anywhere in the trace JSON.
 */
export default class StorageStateReporter implements Reporter {
	private lastAttempts = new Map<string, TestCase>();
	private problems: string[] = [];

	onTestEnd(test: TestCase, result: TestResult): void {
		if (
			result.status === "passed" &&
			SPEC_FILES.has(path.basename(test.location.file))
		) {
			this.lastAttempts.set(test.id, test);
		}
	}

	async onEnd(): Promise<{ status?: FullResult["status"] } | undefined> {
		for (const test of this.lastAttempts.values()) {
			const expected = EXPECTATIONS[test.title];
			if (!expected) {
				this.problems.push(`Unexpected storageState test: ${test.title}`);
				continue;
			}
			const traceText = await readTraceText(test);
			if (!traceText) {
				this.problems.push(`${test.title}: no trace ZIP found`);
				continue;
			}
			this.verifyTrace(test.title, traceText, expected);
		}

		if (this.problems.length === 0) {
			return undefined;
		}
		console.error(
			`storageState OTLP trace verification failed:\n${this.problems.join("\n")}`,
		);
		return { status: "failed" };
	}

	printsToStdio(): boolean {
		return false;
	}

	private verifyTrace(
		title: string,
		traceText: string,
		expected: ExpectedTestTrace,
	): void {
		for (const sentinel of FORBIDDEN_SENTINELS) {
			if (traceText.includes(sentinel)) {
				this.problems.push(
					`${title}: OTLP trace leaked forbidden sentinel "${sentinel}"`,
				);
			}
		}

		const trace = JSON.parse(traceText) as OtlpExport;
		const spans = trace.resourceSpans.flatMap((resource) =>
			resource.scopeSpans.flatMap((scope) => scope.spans),
		);

		const testSpan = spans.find((span) => span.name === "playwright.test");
		if (!testSpan) {
			this.problems.push(`${title}: missing playwright.test span`);
			return;
		}
		this.checkAttrs(
			`${title} [playwright.test]`,
			attributesOf(testSpan),
			expected.testSpan,
		);

		const createContextSteps = spans.filter((span) => {
			if (span.name !== "playwright.test.step") {
				return false;
			}
			const attrs = attributesOf(span);
			return (
				attrs["test.step.category"] === "pw:api" &&
				attrs["test.step.title"] === "Create context"
			);
		});

		if (createContextSteps.length !== expected.createContextSteps.length) {
			this.problems.push(
				`${title}: expected ${expected.createContextSteps.length} Create context steps, found ${createContextSteps.length}`,
			);
			return;
		}

		for (let i = 0; i < createContextSteps.length; i++) {
			const attrs = attributesOf(createContextSteps[i]);
			this.checkAttrs(
				`${title} [Create context #${i + 1}]`,
				attrs,
				expected.createContextSteps[i],
			);

			if (expected.customStepFile) {
				const file = attrs["code.file.path"];
				if (file !== expected.customStepFile) {
					this.problems.push(
						`${title} [Create context #${i + 1}]: expected code.file.path=${expected.customStepFile}, got ${String(file)}`,
					);
				}
			}
		}
	}

	private checkAttrs(
		label: string,
		actual: Record<string, unknown>,
		expected: ExpectedStorageStateAttrs,
	): void {
		if (actual[ATTR_STORAGE_STATE] !== expected.state) {
			this.problems.push(
				`${label}: expected ${ATTR_STORAGE_STATE}=${JSON.stringify(expected.state)}, got ${JSON.stringify(actual[ATTR_STORAGE_STATE])}`,
			);
		}
		if (actual[ATTR_COOKIE_COUNT] !== expected.cookieCount) {
			this.problems.push(
				`${label}: expected ${ATTR_COOKIE_COUNT}=${JSON.stringify(expected.cookieCount)}, got ${JSON.stringify(actual[ATTR_COOKIE_COUNT])}`,
			);
		}
		if (
			JSON.stringify(actual[ATTR_ORIGINS]) !== JSON.stringify(expected.origins)
		) {
			this.problems.push(
				`${label}: expected ${ATTR_ORIGINS}=${JSON.stringify(expected.origins)}, got ${JSON.stringify(actual[ATTR_ORIGINS])}`,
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

async function readTraceText(test: TestCase): Promise<string | undefined> {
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
			(item) => item.filename === TRACE_FILE,
		);
		if (!entry || entry.directory) {
			return undefined;
		}
		return await entry.getData(new TextWriter());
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
