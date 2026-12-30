import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserPageTracker } from "../src/fixture/browser-page-tracker";
import {
	captureBrowserNewContext,
	handOffStepAttribution,
	resetBrowserContextCaptureForTest,
	StepAttributionCapture,
} from "../src/fixture/step-attribution-capture";
import type { TestTraceContext } from "../src/fixture/trace-context";
import { resolvePlaywrightOpentelemetryConfig } from "../src/shared/config";
import {
	fixtureHandoffDir,
	STEP_ATTRIBUTION_HANDOFF_FILE,
} from "../src/shared/fixture-handoff";
import { generateSpanId, generateTraceId } from "../src/shared/otel";
import {
	BROWSER_CONTEXT_WRAPPER_FILE,
	STEP_ATTRIBUTION_ATTACHMENT_NAME,
	type StepAttributionHandoff,
} from "../src/shared/step-attribution";
import { temporaryOutputDir } from "./reporter-harness";

const ROOT_DIR = path.dirname(import.meta.dirname);
const THIS_FILE = "test-unit/step-attribution-capture.test.ts";

function createTraceContext(): TestTraceContext {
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

function createFakeBrowserClass() {
	return class FakeBrowser {
		stacks: string[] = [];
		failNext = false;
		nextIndex = 0;

		async newContext() {
			this.stacks.push(new Error().stack ?? "");
			await Promise.resolve();
			if (this.failNext) {
				this.failNext = false;
				throw new Error("context creation failed");
			}
			const index = this.nextIndex++;
			return { _guid: `browser-context@${index}` } as unknown as BrowserContext;
		}
	};
}

function createInstrumentedContext(guid: string) {
	const listeners: Array<{
		onBeforeCall?: (...args: unknown[]) => Promise<void>;
		onAfterCall?: (...args: unknown[]) => Promise<void>;
	}> = [];
	const removeListener = vi.fn();
	const serverContext = {
		guid,
		instrumentation: {
			addListener: vi.fn((listener) => listeners.push(listener)),
			removeListener,
		},
	};
	const context = {
		_guid: guid,
		_connection: { toImpl: () => serverContext },
	} as unknown as BrowserContext;
	return { context, serverContext, listeners, removeListener };
}

function createPage(guid: string, context: BrowserContext): Page {
	const frame = {};
	const page = {
		_guid: guid,
		url: () => "about:blank",
		context: () => context,
		mainFrame: () => frame,
	} as unknown as Page;
	(frame as { page: () => Page }).page = () => page;
	return page;
}

describe("browser.newContext capture", () => {
	afterEach(() => {
		resetBrowserContextCaptureForTest();
	});

	it("records newContext calls with relative call sites while staying off Playwright's stack", async () => {
		const FakeBrowser = createFakeBrowserClass();
		const browser = new FakeBrowser();
		captureBrowserNewContext(browser as unknown as Browser);
		// Wrapping twice is a no-op.
		const wrapped = FakeBrowser.prototype.newContext;
		captureBrowserNewContext(browser as unknown as Browser);
		expect(FakeBrowser.prototype.newContext).toBe(wrapped);

		const tracker = new BrowserPageTracker(createTraceContext());
		const discovered: BrowserContext[] = [];
		const capture = new StepAttributionCapture({
			rootDir: ROOT_DIR,
			browserPageTracker: tracker,
			onContextDiscovered: (ctx) => discovered.push(ctx),
		});

		const ctxA = await browser.newContext();
		const ctxB = await browser.newContext();
		const handoff = capture.stop();

		expect(discovered).toEqual([ctxA, ctxB]);
		expect(handoff.calls).toHaveLength(2);
		expect(handoff.calls[0]).toEqual({
			kind: "new-context",
			contextId: "ctx-0",
			location: {
				file: THIS_FILE,
				line: expect.any(Number),
				column: expect.any(Number),
			},
		});
		expect(handoff.calls[1]).toEqual({
			kind: "new-context",
			contextId: "ctx-1",
			location: {
				file: THIS_FILE,
				line: handoff.calls[0].location!.line + 1,
				column: expect.any(Number),
			},
		});

		// Only the node: wrapper filename appears on the stack, never our TS file.
		const frames = browser.stacks[0].split("\n").slice(1);
		expect(frames[1]).toContain(BROWSER_CONTEXT_WRAPPER_FILE);
		expect(browser.stacks[0]).not.toContain(
			path.join("fixture", "step-attribution-capture"),
		);
	});

	it("omits failed newContext calls and still rethrows the error", async () => {
		const FakeBrowser = createFakeBrowserClass();
		const browser = new FakeBrowser();
		captureBrowserNewContext(browser as unknown as Browser);

		const tracker = new BrowserPageTracker(createTraceContext());
		const capture = new StepAttributionCapture({
			rootDir: ROOT_DIR,
			browserPageTracker: tracker,
		});

		browser.failNext = true;
		await expect(browser.newContext()).rejects.toThrow(
			"context creation failed",
		);
		await browser.newContext();

		const handoff = capture.stop();
		expect(handoff.calls).toEqual([
			expect.objectContaining({
				kind: "new-context",
				contextId: "ctx-0",
			}),
		]);
	});

	it("hands back Playwright's own promise untouched when no recording is active", () => {
		const FakeBrowser = createFakeBrowserClass();
		const promise = Promise.resolve({} as BrowserContext);
		FakeBrowser.prototype.newContext = vi.fn(() => promise);
		const browser = new FakeBrowser();
		captureBrowserNewContext(browser as unknown as Browser);

		expect(browser.newContext()).toBe(promise);
	});
});

describe("StepAttributionCapture", () => {
	afterEach(() => {
		resetBrowserContextCaptureForTest();
	});

	it("records onBeforeCall page/context attribution, links newPage result guids, and ignores internal calls", async () => {
		const tracker = new BrowserPageTracker(createTraceContext());
		const capture = new StepAttributionCapture({
			rootDir: ROOT_DIR,
			browserPageTracker: tracker,
		});

		const owner = createInstrumentedContext("browser-context@owner");
		const member = createInstrumentedContext("browser-context@member");
		capture.setDefaultContext(owner.context);
		capture.addContext(member.context);

		const ownerPage = createPage("page@owner", owner.context);
		const memberPage = createPage("page@member", member.context);
		tracker.registerPage(ownerPage, owner.context);

		// BrowserContext.newPage for memberPage — page registered AFTER onAfterCall to verify lazy guid resolution.
		const newPageProgress = {
			metadata: {
				id: "call@new-page",
				type: "BrowserContext",
				method: "newPage",
				location: {
					file: path.join(ROOT_DIR, "test-e2e/actors.spec.ts"),
					line: 10,
					column: 28,
				},
			},
		};
		await member.listeners[0].onBeforeCall!(newPageProgress, {
			attribution: { context: { guid: "browser-context@member" } },
		});
		await member.listeners[0].onAfterCall!(
			{
				metadata: {
					...newPageProgress.metadata,
					result: { page: { _object: { guid: "page@member" } } },
				},
			},
			{ attribution: { context: { guid: "browser-context@member" } } },
		);
		tracker.registerPage(memberPage, member.context);

		// Regular pw:api call on ownerPage (Playwright 1.63+ shape)
		await owner.listeners[0].onBeforeCall!(
			{
				metadata: {
					id: "call@click",
					type: "Frame",
					method: "click",
					location: {
						file: path.join(ROOT_DIR, "test-e2e/actors.spec.ts"),
						line: 15,
						column: 18,
					},
				},
			},
			{
				attribution: {
					context: { guid: "browser-context@owner" },
					page: { guid: "page@owner" },
				},
			},
		);

		// Expect call on memberPage (Playwright 1.61-1.62 shape)
		await member.listeners[0].onBeforeCall!(
			{
				attribution: {
					context: { guid: "browser-context@member" },
					page: { guid: "page@member" },
				},
			},
			{
				id: "call@expect",
				type: "Frame",
				method: "expect",
				location: {
					file: path.join(ROOT_DIR, "test-e2e/actors.spec.ts"),
					line: 16,
					column: 40,
				},
			},
		);

		// Internal call and internal fixture call are ignored.
		await owner.listeners[0].onBeforeCall!(
			{
				metadata: {
					id: "call@internal",
					type: "Page",
					method: "screencastStart",
					internal: true,
				},
			},
			{
				attribution: {
					context: { guid: "browser-context@owner" },
					page: { guid: "page@owner" },
				},
			},
		);
		await owner.listeners[0].onBeforeCall!(
			{
				metadata: {
					id: "call@fixture-route",
					type: "BrowserContext",
					method: "setNetworkInterceptionPatterns",
					location: {
						file: "/repo/reporter/dist/fixture.mjs",
						line: 100,
						column: 12,
					},
				},
			},
			{ attribution: { context: { guid: "browser-context@owner" } } },
		);

		const handoff = capture.stop();
		expect(handoff).toEqual({
			defaultContextId: "ctx-0",
			calls: [
				{
					kind: "call",
					type: "BrowserContext",
					method: "newPage",
					contextId: "ctx-1",
					pageId: "page-1",
					location: { file: "test-e2e/actors.spec.ts", line: 10, column: 28 },
				},
				{
					kind: "call",
					type: "Frame",
					method: "click",
					contextId: "ctx-0",
					pageId: "page-0",
					location: { file: "test-e2e/actors.spec.ts", line: 15, column: 18 },
				},
				{
					kind: "call",
					type: "Frame",
					method: "expect",
					contextId: "ctx-1",
					pageId: "page-1",
					location: { file: "test-e2e/actors.spec.ts", line: 16, column: 40 },
				},
			],
		});
		expect(owner.removeListener).toHaveBeenCalledWith(owner.listeners[0]);
		expect(member.removeListener).toHaveBeenCalledWith(member.listeners[0]);
	});

	it("degrades gracefully for remote browsers without server instrumentation", () => {
		const tracker = new BrowserPageTracker(createTraceContext());
		const capture = new StepAttributionCapture({
			rootDir: ROOT_DIR,
			browserPageTracker: tracker,
		});
		const remoteContext = {} as unknown as BrowserContext;

		capture.setDefaultContext(remoteContext);
		expect(capture.stop()).toEqual({
			defaultContextId: "ctx-0",
			calls: [],
		});
	});

	it("stops listening without failing when Playwright reports an unrecognized instrumentation shape", async () => {
		const tracker = new BrowserPageTracker(createTraceContext());
		const capture = new StepAttributionCapture({
			rootDir: ROOT_DIR,
			browserPageTracker: tracker,
		});
		const ctx = createInstrumentedContext("browser-context@0");
		capture.addContext(ctx.context);

		await ctx.listeners[0].onBeforeCall!({ unexpected: true }, {});

		expect(ctx.removeListener).toHaveBeenCalledWith(ctx.listeners[0]);
		expect(capture.stop()).toEqual({ calls: [] });
	});
});

describe("step attribution handoff", () => {
	const handoff: StepAttributionHandoff = {
		defaultContextId: "ctx-0",
		calls: [
			{
				kind: "call",
				type: "Frame",
				method: "click",
				contextId: "ctx-0",
				pageId: "page-0",
				location: { file: "app.spec.ts", line: 12, column: 14 },
			},
		],
	};

	function createTestInfo(status: "passed" | "failed" = "passed") {
		const outputDir = temporaryOutputDir();
		return {
			outputDir,
			testInfo: {
				testId: "file-0-test-0",
				retry: 0,
				project: { outputDir },
				expectedStatus: "passed" as const,
				status,
				attach: vi.fn(),
			},
		};
	}

	function handoffFile(outputDir: string): string {
		return path.join(
			fixtureHandoffDir(outputDir, "file-0-test-0", 0),
			STEP_ATTRIBUTION_HANDOFF_FILE,
		);
	}

	it("writes the handoff file by default", async () => {
		const { outputDir, testInfo } = createTestInfo();

		await handOffStepAttribution(
			handoff,
			resolvePlaywrightOpentelemetryConfig({ storeTraceZip: true }),
			{ trace: "on", testInfo: testInfo as never },
		);

		expect(
			JSON.parse(await fs.readFile(handoffFile(outputDir), "utf-8")),
		).toEqual(handoff);
		expect(testInfo.attach).not.toHaveBeenCalled();
	});

	it("attaches step attribution when attachFixtureData is enabled", async () => {
		const { outputDir, testInfo } = createTestInfo();

		await handOffStepAttribution(
			handoff,
			resolvePlaywrightOpentelemetryConfig({
				storeTraceZip: true,
				attachFixtureData: true,
			}),
			{ trace: "on", testInfo: testInfo as never },
		);

		expect(testInfo.attach).toHaveBeenCalledWith(
			STEP_ATTRIBUTION_ATTACHMENT_NAME,
			{
				body: JSON.stringify(handoff),
				contentType: "application/json",
			},
		);
		expect(existsSync(handoffFile(outputDir))).toBe(false);
	});

	it("skips handoff when empty or when trace retention discards the test", async () => {
		const config = resolvePlaywrightOpentelemetryConfig({
			storeTraceZip: true,
			attachFixtureData: true,
		});
		const passed = createTestInfo("passed");
		await handOffStepAttribution(handoff, config, {
			trace: "retain-on-failure",
			testInfo: passed.testInfo as never,
		});
		const empty = createTestInfo("passed");
		await handOffStepAttribution({ calls: [] }, config, {
			trace: "on",
			testInfo: empty.testInfo as never,
		});

		expect(passed.testInfo.attach).not.toHaveBeenCalled();
		expect(empty.testInfo.attach).not.toHaveBeenCalled();
	});

	it("warns instead of failing the test when storage fails", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { testInfo } = createTestInfo();
		testInfo.attach.mockRejectedValue(new Error("disk full"));

		await handOffStepAttribution(
			handoff,
			resolvePlaywrightOpentelemetryConfig({
				storeTraceZip: true,
				attachFixtureData: true,
			}),
			{ trace: "on", testInfo: testInfo as never },
		);

		expect(warn).toHaveBeenCalledWith(
			"Failed to store step attribution: disk full",
		);
		warn.mockRestore();
	});
});
