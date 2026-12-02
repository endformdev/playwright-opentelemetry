import fs from "node:fs/promises";
import path from "node:path";
import type {
	FullConfig,
	FullResult,
	Reporter,
	TestCase,
	TestResult,
	TestStep,
} from "@playwright/test/reporter";
import { BlobReader, TextWriter, ZipReader } from "@zip.js/zip.js";

const SPEC_FILE = "step-fields.spec.ts";
const TRACE_FILE = "traces/playwright-opentelemetry.json";
const PARAM_PREFIX = "test.step.param.";

interface Attempt {
	test: TestCase;
	result: TestResult;
}

/** A step's fields as a test model reads them, wherever they came from. */
interface StepFields {
	title: string;
	category: string;
	subtitle?: string;
	/** Each param as text: a string as it is, any other value as JSON. */
	params?: Record<string, string>;
	startTimeMs: number;
	location?: { file: string; line: number; column: number };
}

interface StepNode {
	fields: StepFields;
	steps: StepNode[];
}

/**
 * Checks that the step spans the reporter wrote for ./step-fields.spec.ts hold
 * every field of the steps Playwright reported, and fails the run when they
 * don't. Endform's runner reads a test's steps from Playwright's step events,
 * and builds test models from the spans later, so both have to be the same
 * steps, in the same tree, with the same fields: the tree of steps outside
 * hooks, with the steps inside each in the order they started.
 */
export default class StepFieldsReporter implements Reporter {
	private rootDir = "";
	private lastAttempts = new Map<string, Attempt>();
	private problems: string[] = [];

	onBegin(config: FullConfig): void {
		this.rootDir = config.rootDir;
	}

	onTestEnd(test: TestCase, result: TestResult): void {
		// Only a test's last attempt keeps its trace ZIP.
		if (test.location.file.endsWith(SPEC_FILE)) {
			this.lastAttempts.set(test.id, { test, result });
		}
	}

	async onEnd(): Promise<{ status?: FullResult["status"] } | undefined> {
		// The reporter writes each test's trace ZIP in its own `onEnd`, which
		// runs before this one.
		for (const attempt of this.lastAttempts.values()) {
			const trace = await readTrace(attempt.test);
			if (!trace) {
				this.problems.push(`${attempt.test.title}: no trace ZIP`);
				continue;
			}
			this.compare(attempt, trace);
		}

		if (this.problems.length === 0) {
			return undefined;
		}
		console.error(
			`The step spans don't hold the steps Playwright reported:\n${this.problems.join("\n")}`,
		);
		return { status: "failed" };
	}

	printsToStdio(): boolean {
		return false;
	}

	private compare(attempt: Attempt, trace: OtlpExport): void {
		// Playwright builds a result's steps from its `stepBegin` events, field
		// for field, as Endform's runner reads them.
		const body = this.reportedTree(attempt.result.steps).filter(
			(root) => root.fields.category !== "hook",
		);
		// The reporter leaves out its fixture's steps, and puts the test's
		// call site in place of its request wrapper: neither may be in the
		// test body, where the runner reads steps.
		for (const step of descendants(body)) {
			const file = step.fields.location?.file ?? "";
			if (file.startsWith("node:") || /(^|\/)dist\//.test(file)) {
				this.problems.push(
					`${attempt.test.title}: "${step.fields.title}" is located in ${file}`,
				);
			}
		}

		const reported = lines(body);
		const written = lines(spanTree(trace));
		const length = Math.max(reported.length, written.length);
		for (let index = 0; index < length; index++) {
			if (reported[index] !== written[index]) {
				this.problems.push(
					`${attempt.test.title}: step ${index} reported ${reported[index] ?? "nothing"}, span holds ${written[index] ?? "nothing"}`,
				);
				return;
			}
		}
	}

	private reportedTree(steps: TestStep[]): StepNode[] {
		return steps.map((step) => ({
			fields: {
				title: step.title,
				category: step.category,
				// An empty subtitle reads as none.
				subtitle: step.subtitle || undefined,
				params: paramTexts(step.params),
				startTimeMs: step.startTime.getTime(),
				location: step.location && {
					file: relativeFile(this.rootDir, step.location.file),
					line: step.location.line,
					column: step.location.column,
				},
			},
			steps: this.reportedTree(step.steps),
		}));
	}
}

interface OtlpExport {
	resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }>;
}

interface OtlpSpan {
	spanId: string;
	parentSpanId?: string;
	name: string;
	startTimeUnixNano: string;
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

/**
 * The step spans as a reader of the trace keeps them: the roots that aren't
 * hooks, with the steps inside each in the order the trace holds them.
 */
function spanTree(trace: OtlpExport): StepNode[] {
	const spans = trace.resourceSpans.flatMap((resource) =>
		resource.scopeSpans.flatMap((scope) => scope.spans),
	);
	const testSpan = spans.find((span) => span.name === "playwright.test");
	const steps = spans
		.filter((span) => span.name === "playwright.test.step")
		.map((span) => ({ span, attributes: attributesOf(span) }));

	const nodes = new Map<string, StepNode>();
	for (const { span, attributes } of steps) {
		const nanoseconds = BigInt(span.startTimeUnixNano);
		const params = Object.entries(attributes).filter(([key]) =>
			key.startsWith(PARAM_PREFIX),
		);
		nodes.set(span.spanId, {
			fields: {
				title: String(attributes["test.step.title"]),
				category: String(attributes["test.step.category"]),
				subtitle: attributes["test.step.subtitle"] as string | undefined,
				params:
					params.length === 0
						? undefined
						: Object.fromEntries(
								params.map(([key, value]) => [
									key.slice(PARAM_PREFIX.length),
									typeof value === "string" ? value : JSON.stringify(value),
								]),
							),
				startTimeMs:
					nanoseconds % 1_000_000n === 0n
						? Number(nanoseconds / 1_000_000n)
						: Number.NaN,
				location: locationOf(attributes),
			},
			steps: [],
		});
	}

	const roots: StepNode[] = [];
	for (const { span } of steps) {
		const node = nodes.get(span.spanId)!;
		const parent =
			span.parentSpanId === testSpan?.spanId
				? undefined
				: nodes.get(span.parentSpanId ?? "");
		(parent ? parent.steps : roots).push(node);
	}
	return roots.filter((root) => root.fields.category !== "hook");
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

function locationOf(
	attributes: Record<string, unknown>,
): StepFields["location"] {
	const file = attributes["code.file.path"];
	if (typeof file !== "string") {
		return undefined;
	}
	return {
		file,
		line: Number(attributes["code.line.number"]),
		column: Number(attributes["code.column.number"]),
	};
}

/**
 * The params as Endform's runner reads them from the step event: a string as
 * it is, any other value as JSON with the keys of each object in order.
 */
function paramTexts(params: unknown): StepFields["params"] {
	if (typeof params !== "object" || params === null) {
		return undefined;
	}
	const entries = Object.entries(params);
	if (entries.length === 0) {
		return undefined;
	}
	return Object.fromEntries(
		entries.map(([key, value]) => [
			key,
			typeof value === "string" ? value : JSON.stringify(sortedKeys(value)),
		]),
	);
}

function sortedKeys(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(sortedKeys);
	}
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(
			Object.entries(value)
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([key, item]) => [key, sortedKeys(item)]),
		);
	}
	return value;
}

function descendants(steps: StepNode[]): StepNode[] {
	return steps.flatMap((step) => [step, ...descendants(step.steps)]);
}

/** Each step in the tree, a step and then the steps inside it, as a line. */
function lines(steps: StepNode[], depth = 0): string[] {
	return steps.flatMap((step) => [
		`${"  ".repeat(depth)}${JSON.stringify(step.fields)}`,
		...lines(step.steps, depth + 1),
	]);
}

/**
 * The file as Endform's `relative_file` makes it: relative to `rootDir` when
 * it is absolute, with `/` between its parts.
 */
function relativeFile(rootDir: string, file: string): string {
	const relative = path.isAbsolute(file) ? path.relative(rootDir, file) : file;
	return relative.replace(/\\/g, "/");
}
