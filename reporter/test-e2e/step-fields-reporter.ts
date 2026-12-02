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
/** Where to record the corpus, when set. */
const CORPUS_DIR_ENV = "STEP_FIELDS_CORPUS_DIR";
/** What the corpus says the config's directory is, in place of this machine's. */
const CORPUS_CONFIG_DIR = "/workspace";

/**
 * A step as Endform's runner reads it from Playwright's `stepBegin` event:
 * the shape of its `StepStarted`. `extra` holds the event's other fields
 * that Playwright set: `subtitle` and, from 1.63, `params`.
 */
interface StepStarted {
	test: { describes: string[]; caseName: string; retry: number };
	testId: string;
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
	params?: string;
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
 *
 * With STEP_FIELDS_CORPUS_DIR set, it also records, for each test, the steps
 * as the runner gets them and the trace the reporter wrote, for Endform's
 * round-trip test. See ../scripts/capture-step-fields.ts.
 */
export default class StepFieldsReporter implements Reporter {
	private rootDir = "";
	private configDir = "";
	private version = "";
	private attempts = new Map<string, Attempt>();
	private problems: string[] = [];

	onBegin(config: FullConfig): void {
		this.rootDir = config.rootDir;
		// The `rootDir` is the `testDir`. The fixture's files are outside it.
		this.configDir = config.configFile
			? path.dirname(config.configFile)
			: config.rootDir;
		this.version = config.version;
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
			test: { describes: [], caseName: test.title, retry: result.retry },
			testId: test.id,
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

		const corpusDir = process.env[CORPUS_DIR_ENV];
		for (const attempt of lastAttempts.values()) {
			const trace = await readTrace(attempt.test);
			if (!trace) {
				this.problems.push(`${attempt.test.title}: no trace ZIP`);
				continue;
			}
			this.compare(attempt, trace);
			if (corpusDir) {
				await this.writeCorpusFile(corpusDir, attempt, trace);
			}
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
		const reported = lines(this.reportedTree(attempt.steps));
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
					params:
						step.extra.params === undefined
							? undefined
							: JSON.stringify(step.extra.params),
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

	private async writeCorpusFile(
		corpusDir: string,
		attempt: Attempt,
		trace: OtlpExport,
	): Promise<void> {
		const corpus = {
			playwrightVersion: this.version,
			rootDir: this.rootDir,
			test: attempt.test.title,
			steps: attempt.steps,
			trace,
		};
		const json = JSON.stringify(corpus, null, "\t")
			.split(this.configDir)
			.join(CORPUS_CONFIG_DIR);
		const dir = path.join(corpusDir, `playwright-${this.version}`);
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(
			path.join(dir, `${slug(attempt.test.title)}.json`),
			`${json}\n`,
		);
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
	boolValue?: boolean;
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
 * hooks, with the steps inside each in the order of their `test.step.index`.
 */
function spanTree(trace: OtlpExport): StepNode[] {
	const spans = trace.resourceSpans.flatMap((resource) =>
		resource.scopeSpans.flatMap((scope) => scope.spans),
	);
	const testSpan = spans.find((span) => span.name === "playwright.test");
	const steps = spans
		.filter((span) => span.name === "playwright.test.step")
		.map((span) => ({ span, attributes: attributesOf(span) }))
		.sort(
			(a, b) =>
				Number(a.attributes["test.step.index"]) -
				Number(b.attributes["test.step.index"]),
		);

	const nodes = new Map<string, StepNode>();
	for (const { span, attributes } of steps) {
		const nanoseconds = BigInt(span.startTimeUnixNano);
		const location =
			locationOf(attributes, "test.step.location.") ??
			locationOf(attributes, "code.");
		nodes.set(span.spanId, {
			fields: {
				title: String(attributes["test.step.title"]),
				category: String(attributes["test.step.category"]),
				subtitle: attributes["test.step.subtitle"] as string | undefined,
				params: attributes["test.step.params"] as string | undefined,
				startTimeMs:
					nanoseconds % 1_000_000n === 0n
						? Number(nanoseconds / 1_000_000n)
						: Number.NaN,
				location,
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
				value.boolValue,
		]),
	);
}

function locationOf(
	attributes: Record<string, unknown>,
	prefix: string,
): StepFields["location"] {
	const file = attributes[`${prefix}file.path`];
	if (typeof file !== "string") {
		return undefined;
	}
	return {
		file,
		line: Number(attributes[`${prefix}line.number`]),
		column: Number(attributes[`${prefix}column.number`]),
	};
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

function slug(title: string): string {
	return title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
}
