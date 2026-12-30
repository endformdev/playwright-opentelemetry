import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Browser } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	captureBrowserContextStorageState,
	handOffStorageState,
	resetStorageStateCaptureForTest,
	startStorageStateRecording,
} from "../src/fixture/storage-state-capture";
import { resolvePlaywrightOpentelemetryConfig } from "../src/shared/config";
import {
	fixtureHandoffDir,
	STORAGE_STATE_HANDOFF_FILE,
} from "../src/shared/fixture-handoff";
import {
	BROWSER_CONTEXT_WRAPPER_FILE,
	STORAGE_STATE_ATTACHMENT_NAME,
	type StorageStateHandoff,
} from "../src/shared/storage-state";
import { temporaryOutputDir } from "./reporter-harness";

const ROOT_DIR = path.dirname(import.meta.dirname);
const THIS_FILE = "test-unit/storage-state-capture.test.ts";

function createBrowserClass() {
	return class FakeBrowser {
		stacks: string[] = [];
		receivedOptions: unknown[] = [];
		failure: Error | undefined;

		async newContext(options?: unknown) {
			this.receivedOptions.push(options);
			this.stacks.push(new Error().stack ?? "");
			await Promise.resolve();
			if (this.failure) {
				throw this.failure;
			}
			return { options };
		}

		async newPage(options?: unknown) {
			const context = await this.newContext(options);
			return { context };
		}
	};
}

function createCapturedBrowser() {
	const FakeBrowser = createBrowserClass();
	const browser = new FakeBrowser();
	captureBrowserContextStorageState(browser as unknown as Browser, ROOT_DIR);
	return browser;
}

describe("Browser.newContext / newPage storageState capture", () => {
	afterEach(() => {
		resetStorageStateCaptureForTest();
	});

	it("records sanitized storageState, frames, and timing for string path, inline object, empty reset, and inherited default", async () => {
		const browser = createCapturedBrowser();
		const recording = startStorageStateRecording({
			rootDir: ROOT_DIR,
			defaultStorageState: { kind: "path", path: ".auth/default.json" },
		});

		await browser.newContext({ storageState: ".auth/admin.json" });
		await browser.newContext({
			storageState: {
				cookies: [
					{
						name: "session",
						value: "super-secret-cookie-value",
						domain: "cookie-secret.example.com",
						path: "/",
						expires: -1,
						httpOnly: true,
						secure: true,
						sameSite: "Lax",
					},
				],
				origins: [
					{
						origin: "https://app.example.com",
						localStorage: [
							{ name: "token", value: "super-secret-localstorage-value" },
						],
					},
				],
			},
		});
		await browser.newContext({ storageState: { cookies: [], origins: [] } });
		await browser.newContext({ storageState: undefined });
		await browser.newContext({ viewport: { width: 800, height: 600 } });

		const captured = recording.stop();
		expect(captured).toHaveLength(5);
		expect(captured[0]).toEqual(
			expect.objectContaining({
				kind: "context",
				storageState: { kind: "path", path: ".auth/admin.json" },
				failed: false,
				startTimeMs: expect.any(Number),
				endTimeMs: expect.any(Number),
			}),
		);
		expect(captured[0].frames?.[0]).toEqual({
			file: THIS_FILE,
			line: expect.any(Number),
			column: expect.any(Number),
		});
		expect(captured[1]).toEqual(
			expect.objectContaining({
				kind: "context",
				storageState: {
					kind: "inline",
					cookieCount: 1,
					origins: ["https://app.example.com"],
				},
				failed: false,
			}),
		);
		expect(captured[2]).toEqual(
			expect.objectContaining({
				kind: "context",
				storageState: { kind: "empty" },
				failed: false,
			}),
		);
		expect(captured[3]).toEqual(
			expect.objectContaining({
				kind: "context",
				failed: false,
			}),
		);
		expect(captured[3].storageState).toBeUndefined();
		expect(captured[4]).toEqual(
			expect.objectContaining({
				kind: "context",
				storageState: { kind: "path", path: ".auth/default.json" },
				failed: false,
			}),
		);

		expect(captured[1].frames![0].line).toBeGreaterThan(
			captured[0].frames![0].line,
		);
		expect(captured[4].frames![0].line).toBe(captured[3].frames![0].line + 1);

		const serialized = JSON.stringify(captured);
		expect(serialized).not.toContain("super-secret-cookie-value");
		expect(serialized).not.toContain("super-secret-localstorage-value");
		expect(serialized).not.toContain("cookie-secret.example.com");
		expect(serialized).not.toContain('"session"');
	});

	it("keeps its own module off the stack Playwright reads for step locations", async () => {
		const browser = createCapturedBrowser();
		const recording = startStorageStateRecording({ rootDir: ROOT_DIR });

		await browser.newContext({ storageState: ".auth/owner.json" });
		recording.stop();

		const frames = browser.stacks[0].split("\n").slice(1);
		expect(frames[1]).toContain(BROWSER_CONTEXT_WRAPPER_FILE);
		expect(frames[2]).toContain("storage-state-capture.test.ts");
		expect(browser.stacks[0]).not.toContain(
			path.join("fixture", "storage-state-capture"),
		);
		expect(browser.stacks[0]).not.toContain(
			path.join("fixture", "capture-utils"),
		);
	});

	it("records browser.newPage({ storageState }) once as kind 'page' without double-recording newContext", async () => {
		const browser = createCapturedBrowser();
		const recording = startStorageStateRecording({ rootDir: ROOT_DIR });

		await browser.newPage({ storageState: ".auth/member.json" });

		const captured = recording.stop();
		expect(captured).toHaveLength(1);
		expect(captured[0]).toEqual(
			expect.objectContaining({
				kind: "page",
				storageState: { kind: "path", path: ".auth/member.json" },
				failed: false,
			}),
		);
		expect(captured[0].frames?.[0].file).toBe(THIS_FILE);
	});

	it("buffers contexts created before testTraceContext starts (e.g. beforeAll) and drains them into the next test", async () => {
		const browser = createCapturedBrowser();

		// Simulated beforeAll calls before startStorageStateRecording:
		await browser.newContext();
		await browser.newContext({ storageState: ".auth/setup.json" });

		const recording = startStorageStateRecording({
			rootDir: ROOT_DIR,
			defaultStorageState: { kind: "path", path: ".auth/project.json" },
		});
		const captured = recording.stop();

		expect(captured).toHaveLength(2);
		expect(captured[0].storageState).toEqual({
			kind: "path",
			path: ".auth/project.json",
		});
		expect(captured[1].storageState).toEqual({
			kind: "path",
			path: ".auth/setup.json",
		});

		// Subsequent tests do not see the drained beforeAll entries again.
		const nextRecording = startStorageStateRecording({ rootDir: ROOT_DIR });
		expect(nextRecording.stop()).toEqual([]);
	});

	it("preserves resolved contexts and marks pre-RPC storageState read errors while rethrowing", async () => {
		const FakeBrowser = createBrowserClass();
		const createdContext = { options: undefined };
		FakeBrowser.prototype.newContext = vi.fn(
			async () => createdContext,
		) as typeof FakeBrowser.prototype.newContext;
		const browser = new FakeBrowser();
		captureBrowserContextStorageState(browser as unknown as Browser, ROOT_DIR);

		expect(await browser.newContext()).toBe(createdContext);

		const recording = startStorageStateRecording({ rootDir: ROOT_DIR });
		expect(await browser.newContext({ storageState: ".auth/a.json" })).toBe(
			createdContext,
		);
		recording.stop();

		const failing = createCapturedBrowser();
		const readError = new Error(
			"Error reading storage state from .auth/missing.json:\nENOENT",
		);
		failing.failure = readError;
		const rpcError = new Error("browser.newContext: cookie domain invalid");

		const failureRecording = startStorageStateRecording({ rootDir: ROOT_DIR });
		await expect(
			failing.newContext({ storageState: ".auth/missing.json" }),
		).rejects.toBe(readError);
		failing.failure = rpcError;
		await expect(
			failing.newContext({ storageState: { cookies: [], origins: [] } }),
		).rejects.toBe(rpcError);

		const captured = failureRecording.stop();
		expect(captured).toHaveLength(2);
		expect(captured[0]).toEqual(
			expect.objectContaining({ failed: true, failedBeforeRpc: true }),
		);
		expect(captured[1]).toEqual(expect.objectContaining({ failed: true }));
		expect(captured[1].failedBeforeRpc).toBeUndefined();
	});

	it("wraps Browser prototype once and also supports plain mock browser objects", async () => {
		const FakeBrowser = createBrowserClass();
		const first = new FakeBrowser();
		captureBrowserContextStorageState(first as unknown as Browser, ROOT_DIR);
		const wrapped = FakeBrowser.prototype.newContext;
		captureBrowserContextStorageState(
			new FakeBrowser() as unknown as Browser,
			ROOT_DIR,
		);
		expect(FakeBrowser.prototype.newContext).toBe(wrapped);

		const plainBrowser = {
			newContext: vi.fn(async (_options?: unknown) => ({})),
		};
		captureBrowserContextStorageState(
			plainBrowser as unknown as Browser,
			ROOT_DIR,
		);
		const recording = startStorageStateRecording({ rootDir: ROOT_DIR });
		await plainBrowser.newContext({ storageState: ".auth/plain.json" });
		expect(recording.stop()).toEqual([
			expect.objectContaining({
				kind: "context",
				storageState: { kind: "path", path: ".auth/plain.json" },
			}),
		]);
	});
});

describe("storageState handoff", () => {
	const handoff: StorageStateHandoff = {
		defaultStorageState: { kind: "path", path: ".auth/owner.json" },
		contexts: [
			{
				kind: "context",
				storageState: { kind: "path", path: ".auth/admin.json" },
				frames: [{ file: "auth.spec.ts", line: 10, column: 20 }],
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
			STORAGE_STATE_HANDOFF_FILE,
		);
	}

	it("writes to the attempt's handoff directory by default", async () => {
		const { outputDir, testInfo } = createTestInfo();

		await handOffStorageState(
			handoff,
			resolvePlaywrightOpentelemetryConfig({ storeTraceZip: true }),
			{ trace: "on", testInfo: testInfo as never },
		);

		expect(
			JSON.parse(await fs.readFile(handoffFile(outputDir), "utf-8")),
		).toEqual(handoff);
		expect(testInfo.attach).not.toHaveBeenCalled();
	});

	it("attaches with attachFixtureData for merge-reports compatibility", async () => {
		const { outputDir, testInfo } = createTestInfo();

		await handOffStorageState(
			handoff,
			resolvePlaywrightOpentelemetryConfig({
				storeTraceZip: true,
				attachFixtureData: true,
			}),
			{ trace: "on", testInfo: testInfo as never },
		);

		expect(testInfo.attach).toHaveBeenCalledWith(
			STORAGE_STATE_ATTACHMENT_NAME,
			{
				body: JSON.stringify(handoff),
				contentType: "application/json",
			},
		);
		expect(existsSync(handoffFile(outputDir))).toBe(false);
	});

	it("writes nothing when no storageState signal is present or trace is not retained", async () => {
		const config = resolvePlaywrightOpentelemetryConfig({
			storeTraceZip: true,
			attachFixtureData: true,
		});

		const emptySignal = createTestInfo();
		await handOffStorageState(
			{
				contexts: [
					{
						kind: "context",
						frames: [{ file: "a.spec.ts", line: 5, column: 10 }],
					},
				],
			},
			config,
			{ trace: "on", testInfo: emptySignal.testInfo as never },
		);
		expect(emptySignal.testInfo.attach).not.toHaveBeenCalled();

		const notRetained = createTestInfo("passed");
		await handOffStorageState(handoff, config, {
			trace: "retain-on-failure",
			testInfo: notRetained.testInfo as never,
		});
		expect(notRetained.testInfo.attach).not.toHaveBeenCalled();
	});

	it("warns instead of failing the test when storage fails", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { testInfo } = createTestInfo();
		testInfo.attach.mockRejectedValue(new Error("disk full"));

		await handOffStorageState(
			handoff,
			resolvePlaywrightOpentelemetryConfig({
				storeTraceZip: true,
				attachFixtureData: true,
			}),
			{ trace: "on", testInfo: testInfo as never },
		);

		expect(warn).toHaveBeenCalledWith(
			"Failed to store storageState metadata: disk full",
		);
		warn.mockRestore();
	});
});
