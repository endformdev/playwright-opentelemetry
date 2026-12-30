import fs from "node:fs/promises";
import path from "node:path";
import type {
	FullConfig,
	FullResult,
	Reporter,
	Suite,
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
	"project-cookie-domain.internal.test",
	"project_token",
	"project-ls-sentinel",
	"override_session",
	"override-cookie-sentinel",
	"override-cookie-domain.internal.test",
	"override_token",
	"override-ls-sentinel",
	"inline_session",
	"inline-cookie-sentinel",
	"inline-cookie-domain.internal.test",
	"inline_token",
	"inline-ls-sentinel",
	"custom_session",
	"custom-cookie-sentinel",
	"custom-cookie-domain.internal.test",
	"custom_prefs",
	"custom-prefs-sentinel",
	"custom_token",
	"custom-ls-sentinel",
	"broken_cookie",
	"broken-cookie-sentinel",
];

interface ExpectedStorageStateAttrs {
	state?: string;
	cookieCount?: number;
	origins?: string[];
	/** Expected whether the step had an error status. */
	failed?: boolean;
}

interface ExpectedTestTrace {
	specFile: string;
	testSpan: ExpectedStorageStateAttrs;
	/** Expected attributes for each `Create context` step (when asserted). */
	createContextSteps?: ExpectedStorageStateAttrs[];
	/** Expected attributes for each `Create page` step in trace order (when asserted). */
	createPageSteps?: ExpectedStorageStateAttrs[];
	/**
	 * Verifies ground-truth parent `test.step` assertions: any `Create context`
	 * step under a matching parent prefix must either equal the expected state
	 * or omit it (never swap labels).
	 */
	groundTruthParentStates?: Record<string, string>;
	/** Expected spec file for custom `Create context` steps outside hooks. */
	customStepFile?: string;
}

const EXPECTATIONS: Record<string, ExpectedTestTrace> = {
	"anonymous test has no storageState attributes": {
		specFile: "storage-state.spec.ts",
		testSpan: {},
		createContextSteps: [{}],
	},
	"test.use file path storageState": {
		specFile: "storage-state.spec.ts",
		testSpan: { state: "fixtures/override-auth.json" },
		createContextSteps: [{ state: "fixtures/override-auth.json" }],
	},
	"test.use contextOptions storageState": {
		specFile: "storage-state.spec.ts",
		testSpan: { state: "fixtures/override-auth.json" },
		createContextSteps: [{ state: "fixtures/override-auth.json" }],
	},
	"test.use inline storageState": {
		specFile: "storage-state.spec.ts",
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
		specFile: "storage-state.spec.ts",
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
	"browser.newPage, helpers, continuation line, and concurrent Promise.all storageState":
		{
			specFile: "storage-state.spec.ts",
			testSpan: {},
			// `regularPage = await helperContext.newPage()` runs right BEFORE
			// `ownedPage = await browser.newPage({ storageState })` and must NOT
			// steal its storageState attribute.
			createPageSteps: [{}, { state: "fixtures/override-auth.json" }],
			groundTruthParentStates: {
				"ground-truth-file-": "fixtures/override-auth.json",
				"ground-truth-empty-": "empty",
			},
			customStepFile: "storage-state.spec.ts",
		},
	"inherits project-level storageState": {
		specFile: "storage-state-project.spec.ts",
		testSpan: { state: "fixtures/project-auth.json" },
		createContextSteps: [{ state: "fixtures/project-auth.json" }],
	},
	"opts out of project storageState with empty reset": {
		specFile: "storage-state-project.spec.ts",
		testSpan: { state: "empty" },
		createContextSteps: [{ state: "empty" }],
	},
	"overrides project storageState with file path": {
		specFile: "storage-state-project.spec.ts",
		testSpan: { state: "fixtures/override-auth.json" },
		createContextSteps: [{ state: "fixtures/override-auth.json" }],
	},
	"browser.newContext inside project-authenticated test": {
		specFile: "storage-state-project.spec.ts",
		testSpan: { state: "fixtures/project-auth.json" },
		createContextSteps: [
			{ state: "fixtures/project-auth.json" },
			{ state: "fixtures/override-auth.json" },
			{ state: "empty" },
			{},
		],
		customStepFile: "storage-state-project.spec.ts",
	},
	"attributes beforeAll browser.newContext to project storageState": {
		specFile: "storage-state-project.spec.ts",
		testSpan: { state: "fixtures/project-auth.json" },
		createContextSteps: [{ state: "fixtures/project-auth.json" }],
		customStepFile: "storage-state-project.spec.ts",
	},
};

/**
 * Verifies the OTLP trace ZIPs written for `./storage-state.spec.ts` and
 * `./storage-state-project.spec.ts`: sanitized attributes on `playwright.test`,
 * `Create context`, and `Create page` step spans, preserved step locations,
 * completeness of expected tests, and zero secret leakage in the trace JSON.
 */
export default class StorageStateReporter implements Reporter {
	private seenSpecFiles = new Set<string>();
	private lastAttempts = new Map<string, { test: TestCase; status: string }>();
	private problems: string[] = [];

	onBegin(_config: FullConfig, suite: Suite): void {
		for (const test of suite.allTests()) {
			const file = path.basename(test.location.file);
			if (SPEC_FILES.has(file)) {
				this.seenSpecFiles.add(file);
			}
		}
	}

	onTestEnd(test: TestCase, result: TestResult): void {
		const file = path.basename(test.location.file);
		if (SPEC_FILES.has(file)) {
			this.seenSpecFiles.add(file);
			this.lastAttempts.set(test.id, { test, status: result.status });
		}
	}

	async onEnd(): Promise<{ status?: FullResult["status"] } | undefined> {
		const verifiedTitles = new Set<string>();
		for (const { test, status } of this.lastAttempts.values()) {
			if (status !== "passed") {
				this.problems.push(
					`${test.title}: expected passed status, got ${status}`,
				);
				continue;
			}
			const expected = EXPECTATIONS[test.title];
			if (!expected) {
				this.problems.push(`Unexpected storageState test: ${test.title}`);
				continue;
			}
			verifiedTitles.add(test.title);
			const traceText = await readTraceText(test);
			if (!traceText) {
				this.problems.push(`${test.title}: no trace ZIP found`);
				continue;
			}
			this.verifyTrace(test.title, traceText, expected);
		}

		// Ensure every expected test in any executed spec file actually ran.
		for (const [title, expected] of Object.entries(EXPECTATIONS)) {
			if (
				this.seenSpecFiles.has(expected.specFile) &&
				!verifiedTitles.has(title)
			) {
				this.problems.push(
					`Expected storageState test did not run: "${title}" (${expected.specFile})`,
				);
			}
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

		const createContextSteps = apiSteps(spans, "Create context");
		if (expected.createContextSteps) {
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
			}
		}

		if (expected.groundTruthParentStates) {
			const failedInline = createContextSteps.find(
				(span) => span.status?.code === 2,
			);
			if (!failedInline) {
				this.problems.push(`${title}: expected a failed Create context step`);
			} else {
				this.checkAttrs(
					`${title} [failed inline Create context]`,
					attributesOf(failedInline),
					{ state: "inline", cookieCount: 1 },
				);
			}

			// First two sequential Create context steps are helper-without-await
			// and continuation-line calls: both must match deterministically.
			const sequentialSteps = createContextSteps.filter((span) => {
				const name = String(attributesOf(span)["test.step.name"] ?? "");
				return !name.includes("ground-truth-");
			});
			if (sequentialSteps.length < 2) {
				this.problems.push(
					`${title}: expected at least 2 sequential Create context steps`,
				);
			} else {
				this.checkAttrs(
					`${title} [helper-without-await]`,
					attributesOf(sequentialSteps[0]),
					{ state: "fixtures/override-auth.json" },
				);
				this.checkAttrs(
					`${title} [continuation-line]`,
					attributesOf(sequentialSteps[1]),
					{ state: "empty" },
				);
			}

			// Every concurrent ground-truth Create context step must NEVER carry
			// the opposite label (either exact match or safely omitted on a tie).
			let groundTruthChecked = 0;
			for (const span of createContextSteps) {
				const attrs = attributesOf(span);
				const stepName = String(attrs["test.step.name"] ?? "");
				for (const [prefix, expectedState] of Object.entries(
					expected.groundTruthParentStates,
				)) {
					if (!stepName.startsWith(prefix)) {
						continue;
					}
					groundTruthChecked++;
					const actualState = attrs[ATTR_STORAGE_STATE];
					if (actualState !== undefined && actualState !== expectedState) {
						this.problems.push(
							`${title} [${stepName}]: swapped label! expected ${expectedState} or omitted, got ${String(actualState)}`,
						);
					}
				}
			}
			if (groundTruthChecked !== 4) {
				this.problems.push(
					`${title}: expected 4 ground-truth Create context steps, found ${groundTruthChecked}`,
				);
			}
		}

		if (expected.customStepFile) {
			for (let i = 0; i < createContextSteps.length; i++) {
				const file = attributesOf(createContextSteps[i])["code.file.path"];
				if (file !== expected.customStepFile) {
					this.problems.push(
						`${title} [Create context #${i + 1}]: expected code.file.path=${expected.customStepFile}, got ${String(file)}`,
					);
				}
			}
		}

		if (expected.createPageSteps) {
			const createPageSteps = apiSteps(spans, "Create page");
			if (createPageSteps.length !== expected.createPageSteps.length) {
				this.problems.push(
					`${title}: expected ${expected.createPageSteps.length} Create page steps, found ${createPageSteps.length}`,
				);
				return;
			}
			for (let i = 0; i < createPageSteps.length; i++) {
				this.checkAttrs(
					`${title} [Create page #${i + 1}]`,
					attributesOf(createPageSteps[i]),
					expected.createPageSteps[i],
				);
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
	status?: { code?: number };
	attributes: Array<{ key: string; value: OtlpValue }>;
}

type OtlpValue = {
	stringValue?: string;
	intValue?: number | string;
	doubleValue?: number;
	boolValue?: boolean;
	arrayValue?: { values: Array<{ stringValue: string }> };
};

function apiSteps(spans: OtlpSpan[], title: string): OtlpSpan[] {
	return spans.filter((span) => {
		if (span.name !== "playwright.test.step") {
			return false;
		}
		const attrs = attributesOf(span);
		return (
			attrs["test.step.category"] === "pw:api" &&
			attrs["test.step.title"] === title
		);
	});
}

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
