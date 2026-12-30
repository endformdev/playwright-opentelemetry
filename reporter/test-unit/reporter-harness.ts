import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Request, Response, Route } from "@playwright/test";
import type {
	FullConfig,
	FullResult,
	Suite,
	TestCase,
	TestResult,
	TestStep,
} from "@playwright/test/reporter";
import {
	propagateRouteTraceHeaders,
	storeRequestTraceContext,
} from "../src/fixture/network-propagator";
import { fixtureCaptureRequestResponse } from "../src/fixture/request-response-capture";
import {
	type TestTraceContext,
	TRACE_CONTEXT_ATTACHMENT_NAME,
} from "../src/fixture/trace-context";
import PlaywrightOpentelemetryReporter from "../src/reporter";
import type { PlaywrightOpentelemetryConfig } from "../src/shared/config";
import { generateSpanId, generateTraceId } from "../src/shared/otel";
import {
	createScreenshotsZip,
	SCREENSHOTS_ATTACHMENT_NAME,
} from "../src/shared/screenshots-zip";
import { onTestFinished } from "vitest";

export interface TestHarnessOptions {
	playwrightOpentelemetry?: Partial<PlaywrightOpentelemetryConfig>;
	config?: ConfigDefinition;
	test: TestDefinition;
	result?: ResultDefinition;
	includeTraceContextAttachment?: boolean;
	afterOtelOnTestEnd?: (test: TestCase, result: TestResult) => void;
}

export interface ConfigDefinition {
	rootDir?: string;
	/** Output directory for the test project (used for trace file coordination) */
	outputDir?: string;
	version?: string;
	projects?: Array<{
		name?: string;
		dependencies?: string[];
		use?: {
			playwrightOpentelemetry?: PlaywrightOpentelemetryConfig;
		};
	}>;
}

export interface TestDefinition {
	id?: string;
	title: string;
	titlePath?: string[];
	expectedStatus?: "passed" | "failed" | "skipped" | "timedOut";
	projectName?: string;
	projectDependencies?: string[];
	tags?: string[];
	annotations?: Array<{
		type: string;
		description?: string;
	}>;
	location?: {
		file: string;
		line: number;
		column?: number;
	};
}

export interface ResultDefinition {
	status?: "passed" | "failed" | "skipped" | "timedOut" | "interrupted";
	startTime?: Date;
	duration?: number;
	retry?: number;
	steps?: StepDefinition[];
	attachments?: Array<{
		name: string;
		contentType: string;
		path?: string;
		body?: Buffer;
	}>;
	annotations?: Array<{
		type: string;
		description?: string;
	}>;
}

export interface NetworkAction {
	/** HTTP request method (GET, POST, etc.) - Required */
	method: string;
	/** Absolute URL - Required */
	url: string;
	/** Server domain name - Required (extracted from URL if not provided) */
	serverAddress?: string;
	/** Server port number - Required (extracted from URL if not provided) */
	serverPort?: number;
	/** HTTP response status code - Conditionally Required if response received */
	statusCode?: number;
	/** Error type if request failed - Conditionally Required if request ended with error */
	errorType?: string;
	/** When the request started (absolute time) */
	startTime?: Date;
	/** Duration of the request in milliseconds */
	duration?: number;
	/** Content-Type response header - used for resource type detection */
	contentType?: string;
	/** Override parent span ID, used when a request belongs under browser.page */
	parentSpanId?: string | null;
}

export interface BrowserPageAction {
	type: "document" | "same-document";
	url: string;
	previousUrl?: string;
	pageId?: string;
	startTime: Date;
	networkActions?: NetworkAction[];
}

export interface StepDefinition {
	title: string;
	subtitle?: string;
	params?: Record<string, unknown>;
	category?: string;
	startTime?: Date;
	duration?: number;
	steps?: StepDefinition[];
	error?: { message: string; stack?: string };
	location?: {
		file: string;
		line: number;
		column?: number;
	};
	networkActions?: NetworkAction[];
	browserPageActions?: BrowserPageAction[];
}

export const DEFAULT_ROOT_DIR = "/Users/test/project/test-e2e";
export const DEFAULT_OUTPUT_DIR = "reporter/test-results/unit-output";
export const DEFAULT_VERSION = "1.63.0";
export const DEFAULT_START_TIME = new Date("2025-11-06T10:00:00.000Z");

/** Generate a unique output directory for a test to avoid conflicts */
export function getUniqueOutputDir(testId?: string): string {
	const uniqueId =
		testId ??
		`test-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
	return `${DEFAULT_OUTPUT_DIR}/${uniqueId}`;
}
const DEFAULT_DURATION = 1000;
const DEFAULT_STEP_DURATION = 100;
const DEFAULT_STEP_CATEGORY = "test.step";

export const DEFAULT_PLAYWRIGHT_OPENTELEMETRY_CONFIG: PlaywrightOpentelemetryConfig =
	{
		otlpEndpoint: { url: "http://localhost:4317/v1/traces" },
		debug: true,
	};

export type { FullConfig, FullResult, Suite, TestCase, TestResult };
// Re-export for convenience in tests
export {
	fixtureCaptureRequestResponse,
	propagateRouteTraceHeaders,
	storeRequestTraceContext,
	PlaywrightOpentelemetryReporter,
};

/**
 * Runs a reporter test with the given options, executing all hooks in the correct order.
 *
 * @example
 * ```typescript
 * // Basic usage with defaults
 * await runReporterTest({
 *   test: { title: "should login" },
 * });
 *
 * // With steps
 * await runReporterTest({
 *   test: { title: "test with steps" },
 *   result: {
 *     steps: [
 *       { title: "Step 1" },
 *       { title: "Step 2", steps: [{ title: "Nested" }] },
 *     ],
 *   },
 * });
 *
 * // Custom config
 * await runReporterTest({
 *   config: { rootDir: "/custom/path" },
 *   test: { title: "my test", location: { file: "/custom/path/test.spec.ts", line: 10 } },
 * });
 * ```
 */
export async function runReporterTest({
	playwrightOpentelemetry,
	config,
	test,
	result,
	includeTraceContextAttachment = true,
	afterOtelOnTestEnd,
}: TestHarnessOptions): Promise<TestHarnessResult> {
	const mergedPlaywrightOpentelemetry: PlaywrightOpentelemetryConfig = {
		...DEFAULT_PLAYWRIGHT_OPENTELEMETRY_CONFIG,
		...playwrightOpentelemetry,
	};

	// Create reporter
	const reporter = new PlaywrightOpentelemetryReporter();

	// Build mock objects
	const mergedConfig = buildConfig(config, mergedPlaywrightOpentelemetry);
	// Generate a unique test ID if not provided
	const testId =
		test.id ?? `test-${test.title.replace(/\s+/g, "-").toLowerCase()}`;
	// Use unique output directory per test to avoid conflicts
	const outputDir = config?.outputDir ?? getUniqueOutputDir(testId);
	const testCase = buildTestCase(
		test,
		outputDir,
		mergedPlaywrightOpentelemetry,
	);
	const testResult = buildTestResult(result, DEFAULT_START_TIME);
	const traceContext = createHarnessTraceContext();
	if (includeTraceContextAttachment) {
		testResult.attachments.push({
			name: TRACE_CONTEXT_ATTACHMENT_NAME,
			contentType: "application/json",
			body: Buffer.from(
				JSON.stringify({
					traceId: traceContext.traceId,
					rootSpanId: traceContext.rootSpanId,
				}),
			),
		});
	}

	// Create mock suite that returns the test case
	const mockSuite = {
		allTests: () => [testCase],
	} as Suite;

	// Execute hooks in order
	reporter.onBegin(mergedConfig, mockSuite);
	await reporter.onTestBegin(testCase, testResult);

	// Execute step hooks (depth-first: begin -> nested -> end)
	if (testResult.steps && testResult.steps.length > 0) {
		await executeStepHooks(
			reporter,
			testCase,
			testResult,
			testResult.steps,
			result?.steps ?? [],
			outputDir,
			traceContext,
		);
	}

	reporter.onTestEnd(testCase, testResult);
	afterOtelOnTestEnd?.(testCase, testResult);
	await reporter.onEnd({} as FullResult);

	return { reporter, testResult };
}

export interface MockNetworkObjects {
	route: Route;
	request: Request;
	response: Response;
}

export interface MockNetworkOptions {
	statusCode?: number;
	/** Request start time (absolute) - used for timing calculation */
	startTime?: Date;
	/** Request duration in milliseconds */
	duration?: number;
	/** Content-Type response header */
	contentType?: string;
}

/**
 * Creates mock Playwright Route, Request, and Response objects for testing the fixture functions.
 * The returned objects can be used with:
 * - propagateRouteTraceHeaders (route + request) - for trace header propagation
 * - fixtureCaptureRequestResponse (request + response) - for capturing request/response data
 *
 * The mock captures headers passed to route.fallback() and exposes them via request.allHeaders()
 */
export function createMockNetworkObjects(
	method: string,
	url: string,
	options?: MockNetworkOptions,
): MockNetworkObjects {
	const statusCode = options?.statusCode ?? 200;
	const duration = options?.duration ?? 100;
	const startTime = options?.startTime ?? new Date();
	const contentType = options?.contentType;

	// Mutable headers object that gets populated when route.fallback is called
	let capturedHeaders: Record<string, string> = {};

	const request = {
		url: () => url,
		method: () => method,
		headers: () => ({}),
		allHeaders: async () => capturedHeaders,
		headerValue: async (name: string) => capturedHeaders[name] ?? null,
		resourceType: () => "other",
		timing: () => ({
			// Playwright timing() returns:
			// - startTime: absolute timestamp in ms since epoch
			// - other values: relative to startTime in ms (-1 if not available)
			startTime: startTime.getTime(),
			domainLookupStart: -1,
			domainLookupEnd: -1,
			connectStart: -1,
			connectEnd: -1,
			secureConnectionStart: -1,
			requestStart: 0,
			responseStart: duration * 0.2, // First byte received at 20% of duration
			responseEnd: duration,
		}),
	} as unknown as Request;

	const response = {
		url: () => url,
		status: () => statusCode,
		request: () => request,
		headerValue: async (name: string) => {
			if (name.toLowerCase() === "content-type") {
				return contentType ?? null;
			}
			return null;
		},
	} as Response;

	const route = {
		request: () => request,
		fetch: async () => response,
		fulfill: async () => {},
		continue: async () => {},
		fallback: async (options?: { headers?: Record<string, string> }) => {
			// Capture headers passed to fallback
			if (options?.headers) {
				capturedHeaders = options.headers;
			}
		},
		abort: async () => {},
	} as unknown as Route;

	return { route, request, response };
}

/**
 * Creates a mock Playwright Route object for testing the fixture propagator
 * @deprecated Use createMockNetworkObjects instead for the new architecture
 */
export function createMockRoute(
	method: string,
	url: string,
	options?: { statusCode?: number },
) {
	return createMockNetworkObjects(method, url, options).route;
}

export function buildConfig(
	def?: ConfigDefinition,
	playwrightOpentelemetry: PlaywrightOpentelemetryConfig = DEFAULT_PLAYWRIGHT_OPENTELEMETRY_CONFIG,
): FullConfig {
	return {
		rootDir: def?.rootDir ?? DEFAULT_ROOT_DIR,
		version: def?.version ?? DEFAULT_VERSION,
		...(def?.projects !== undefined && {
			projects: def.projects.map((project) => ({
				...project,
				use: project.use ?? { playwrightOpentelemetry },
			})),
		}),
	} as FullConfig;
}

export function buildTestCase(
	def: TestDefinition,
	outputDir: string = DEFAULT_OUTPUT_DIR,
	playwrightOpentelemetry: PlaywrightOpentelemetryConfig = DEFAULT_PLAYWRIGHT_OPENTELEMETRY_CONFIG,
): TestCase {
	const titlePath = def.titlePath ?? [
		"",
		def.projectName ?? "chromium",
		"test.spec.ts",
		def.title,
	];

	// Generate a stable test ID from the title if not provided
	const id = def.id ?? `test-${def.title.replace(/\s+/g, "-").toLowerCase()}`;

	// Create a mock parent suite with project info
	const parentSuite = {
		project: () => ({
			...(def.projectName !== undefined && { name: def.projectName }),
			...(def.projectDependencies !== undefined && {
				dependencies: def.projectDependencies,
			}),
			outputDir,
			use: {
				playwrightOpentelemetry,
			},
		}),
	};

	return {
		id,
		title: def.title,
		titlePath: () => titlePath,
		expectedStatus: def.expectedStatus ?? "passed",
		...(def.tags !== undefined && { tags: def.tags }),
		...(def.annotations !== undefined && { annotations: def.annotations }),
		parent: parentSuite,
		location: def.location
			? {
					file: def.location.file,
					line: def.location.line,
					column: def.location.column ?? 1,
				}
			: undefined,
	} as unknown as TestCase;
}

export function buildTestResult(
	def: ResultDefinition | undefined,
	testStartTime: Date = DEFAULT_START_TIME,
): TestResult {
	const startTime = def?.startTime ?? testStartTime;
	const duration = def?.duration ?? DEFAULT_DURATION;

	// Build steps with calculated timing
	const steps = buildSteps(def?.steps ?? [], startTime);

	return {
		status: def?.status ?? "passed",
		retry: def?.retry ?? 0,
		startTime,
		duration,
		steps,
		attachments: def?.attachments ?? [retainedTraceAttachment()],
		annotations: def?.annotations ?? [],
	} as Partial<TestResult> as TestResult;
}

/** A project output directory for one test, removed after it. */
export function temporaryOutputDir(): string {
	const dir = mkdtempSync(
		path.join(os.tmpdir(), "playwright-opentelemetry-output-"),
	);
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/**
 * Writes a screenshots ZIP like the one the fixture attaches with
 * `attachFixtureData`, with one frame per entry, and returns its attachment.
 * The file is removed after the test.
 */
export async function screenshotsAttachment(
	screenshots: Array<{ pageId: string; timestamp: number }> = [
		{ pageId: "page-0", timestamp: 1000 },
	],
) {
	const dir = await fs.mkdtemp(
		path.join(os.tmpdir(), "playwright-opentelemetry-screenshots-"),
	);
	onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));

	const zipPath = path.join(dir, "screenshots.zip");
	const zip = await createScreenshotsZip(
		screenshots.map(({ pageId, timestamp }) => ({
			pageId,
			timestamp,
			file: `${pageId}-${timestamp}.jpeg`,
			contentType: "image/jpeg",
			blob: new Blob([`frame-${pageId}-${timestamp}`]),
		})),
	);
	await fs.writeFile(zipPath, Buffer.from(await zip.arrayBuffer()));
	return {
		name: SCREENSHOTS_ATTACHMENT_NAME,
		contentType: "application/zip",
		path: zipPath,
	};
}

export function retainedTraceAttachment() {
	return {
		name: "trace",
		contentType: "application/zip",
		path: "/tmp/playwright-trace.zip",
	};
}

function buildSteps(
	defs: StepDefinition[],
	parentStartTime: Date,
	offsetMs = 100,
	parentTitlePath: string[] = [],
): TestStep[] {
	let currentOffset = offsetMs;
	const steps: TestStep[] = [];

	for (const def of defs) {
		const stepStartTime =
			def.startTime ?? new Date(parentStartTime.getTime() + currentOffset);
		const duration = def.duration ?? DEFAULT_STEP_DURATION;

		// Build title path for this step (parent titles + current title)
		const stepTitlePath = [...parentTitlePath, def.title];

		// Build nested steps first (they occur during the parent step)
		const nestedSteps = buildSteps(
			def.steps ?? [],
			stepStartTime,
			50,
			stepTitlePath,
		);

		const step: TestStep = {
			title: def.title,
			subtitle: def.subtitle,
			params: def.params,
			titlePath: () => stepTitlePath,
			category: def.category ?? DEFAULT_STEP_CATEGORY,
			startTime: stepStartTime,
			duration,
			steps: nestedSteps,
			error: def.error,
			location: def.location
				? {
						file: def.location.file,
						line: def.location.line,
						column: def.location.column ?? 1,
					}
				: undefined,
		} as TestStep;

		steps.push(step);
		currentOffset += duration + 50; // Add gap between sibling steps
	}

	return steps;
}

/**
 * Simulates a network request happening during a test, calling the fixture functions
 * in the order they would be invoked in real Playwright execution:
 * 1. storeRequestTraceContext - called via context.route() handler, stores request context
 * 2. propagateRouteTraceHeaders - called via context.route() handler, propagates trace headers
 * 3. fixtureCaptureRequestResponse - called via page.on("response"), captures request and response data
 */
export async function simulateNetworkRequest(
	networkAction: NetworkAction,
	testId: string,
	outputDir: string,
	traceContext = createHarnessTraceContext(),
): Promise<void> {
	const { route, request, response } = createMockNetworkObjects(
		networkAction.method,
		networkAction.url,
		{
			statusCode: networkAction.statusCode,
			startTime: networkAction.startTime,
			duration: networkAction.duration,
			contentType: networkAction.contentType,
		},
	);

	// 1. Request context storage via context route handler
	const spanId = storeRequestTraceContext({
		request,
		traceContext,
		parentSpanId: networkAction.parentSpanId ?? traceContext.rootSpanId,
		routeAssociation: networkAction.parentSpanId ? "active-page" : "root",
	});

	// 2. Header propagation via context route handler
	await propagateRouteTraceHeaders({
		route,
		request,
		traceId: traceContext.traceId,
		spanId,
	});

	// 3. Request/Response capture via page "response" event
	//    (response.request() gives us the request, so we capture both together)
	await fixtureCaptureRequestResponse({
		request,
		response,
		traceContext,
	});
}

async function executeStepHooks(
	reporter: PlaywrightOpentelemetryReporter,
	test: TestCase,
	result: TestResult,
	steps: TestStep[],
	stepDefs: StepDefinition[],
	outputDir: string,
	traceContext: TestTraceContext,
) {
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		const stepDef = stepDefs[i];

		// Call onStepBegin
		await reporter.onStepBegin(test, result, step);

		// Execute network actions if present (simulating fixture calls during step)
		if (stepDef?.networkActions) {
			for (const networkAction of stepDef.networkActions) {
				await simulateNetworkRequest(
					networkAction,
					test.id,
					outputDir,
					traceContext,
				);
			}
		}

		if (stepDef?.browserPageActions) {
			for (const browserPageAction of stepDef.browserPageActions) {
				await simulateBrowserPageAction(
					browserPageAction,
					test.id,
					outputDir,
					traceContext,
				);
			}
		}

		// Process nested steps (depth-first)
		if (step.steps && step.steps.length > 0) {
			await executeStepHooks(
				reporter,
				test,
				result,
				step.steps,
				stepDef?.steps ?? [],
				outputDir,
				traceContext,
			);
		}

		// Call onStepEnd
		await reporter.onStepEnd(test, result, step);
	}
}

async function simulateBrowserPageAction(
	browserPageAction: BrowserPageAction,
	testId: string,
	outputDir: string,
	traceContext: TestTraceContext,
): Promise<void> {
	const spanId = generateSpanId();
	const parentSpanId = traceContext.rootSpanId;
	const parsedUrl = new URL(browserPageAction.url);
	const attributes: Record<string, string | number | boolean> = {
		"browser.resource.type": "page",
		"browser.page.id": browserPageAction.pageId ?? "page-1",
		"browser.page.navigation.type": browserPageAction.type,
		"url.full": browserPageAction.url,
		"url.path": parsedUrl.pathname,
	};

	if (parsedUrl.search) {
		attributes["url.query"] = parsedUrl.search.slice(1);
	}

	if (browserPageAction.previousUrl) {
		attributes["browser.page.previous_url"] = browserPageAction.previousUrl;
	}

	traceContext.addSpan({
		traceId: traceContext.traceId,
		spanId,
		parentSpanId,
		name: "browser.page",
		startTime: browserPageAction.startTime,
		endTime: browserPageAction.startTime,
		attributes,
		events: [],
		status: { code: 0 },
		serviceName: "playwright-browser",
	});

	for (const networkAction of browserPageAction.networkActions ?? []) {
		await simulateNetworkRequest(
			{ ...networkAction, parentSpanId: spanId },
			testId,
			outputDir,
			traceContext,
		);
	}
}

function createHarnessTraceContext(): TestTraceContext {
	return {
		traceId: generateTraceId(),
		rootSpanId: generateSpanId(),
		spans: [],
		requestContexts: new WeakMap(),
		addSpan(span) {
			this.spans.push(span);
		},
	};
}

export interface TestHarnessResult {
	reporter: PlaywrightOpentelemetryReporter;
	testResult: TestResult;
}
