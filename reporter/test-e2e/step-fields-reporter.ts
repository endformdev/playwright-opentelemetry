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

/**
 * A step as Endform's runner reads it from Playwright's `stepBegin` event:
 * the fields of its `StepStarted`. `extra` holds the event's other fields
 * that Playwright set: `subtitle` and, from 1.63, `params`.
 */
interface StepStarted {
	id: string;
	parentStepId?: string;
	title: string;
	category: string;
	startTimeMs: number;
	location?: { file: string; line: number; column: number };
	extra: { subtitle?: string; params?: unknown };
}

interface Attempt {
	test: TestCase;
	result: TestResult;
	steps: StepStarted[];
	ids: Map<TestStep, string>;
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
	private attempts = new Map<string, Attempt>();
	private problems: string[] = [];

	onBegin(config: FullConfig): void {
		this.rootDir = config.rootDir;
	}

	onStepBegin(test: TestCase, result: TestResult, step: TestStep): void {
		if (!test.location.file.endsWith(SPEC_FILE)) {
			return;
		}
		const key = `${test.id}:${result.retry}`;
		let attempt = this.attempts.get(key);
		if (!attempt) {
			attempt = { test, result, steps: [], ids: new Map() };
			this.attempts.set(key, attempt);
		}

		const id = `step-${attempt.steps.length + 1}`;
		attempt.ids.set(step, id);
		const parentStepId = step.parent ? attempt.ids.get(step.parent) : undefined;
		const extra: StepStarted["extra"] = {};
		if (step.subtitle !== undefined) extra.subtitle = step.subtitle;
		if (step.params !== undefined) extra.params = step.params;
		attempt.steps.push({
			id,
			...(parentStepId && { parentStepId }),
			title: step.title,
			category: step.category,
			startTimeMs: step.startTime.getTime(),
			...(step.location && {
				location: {
					file: step.location.file,
					line: step.location.line,
					column: step.location.column,
				},
			}),
			extra,
		});
	}

	async onEnd(): Promise<{ status?: FullResult["status"] } | undefined> {
		// The reporter writes each test's trace ZIP in its own `onEnd`, which
		// runs before this one. Only a test's last attempt keeps its ZIP.
		const lastAttempts = new Map<string, Attempt>();
		for (const attempt of this.attempts.values()) {
			const last = lastAttempts.get(attempt.test.id);
			if (!last || last.result.retry < attempt.result.retry) {
				lastAttempts.set(attempt.test.id, attempt);
			}
		}

		for (const attempt of lastAttempts.values()) {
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
		const body = this.reportedTree(attempt.steps);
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

	/** The steps as the runner keeps them: the roots that aren't hooks. */
	private reportedTree(steps: StepStarted[]): StepNode[] {
		const nodes = new Map<string, StepNode>();
		const roots: StepNode[] = [];
		for (const step of steps) {
			const node: StepNode = {
				fields: {
					title: step.title,
					category: step.category,
					// An empty subtitle reads as none.
					subtitle: step.extra.subtitle || undefined,
					params: paramTexts(step.extra.params),
					startTimeMs: step.startTimeMs,
					location: step.location && {
						...step.location,
						file: relativeFile(this.rootDir, step.location.file),
					},
				},
				steps: [],
			};
			nodes.set(step.id, node);
			const parent = step.parentStepId && nodes.get(step.parentStepId);
			(parent ? parent.steps : roots).push(node);
		}
		return roots.filter((root) => root.fields.category !== "hook");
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
