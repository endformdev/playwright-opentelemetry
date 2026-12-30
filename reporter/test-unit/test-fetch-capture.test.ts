import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	handOffTestFetches,
	parseCallSiteFromStack,
	resetTestFetchCaptureForTest,
	runWithTestFetchCapture,
} from "../src/fixture/test-fetch-capture";
import type { TestTraceContext } from "../src/fixture/trace-context";
import { resolvePlaywrightOpentelemetryConfig } from "../src/shared/config";
import {
	fixtureHandoffDir,
	TEST_FETCHES_HANDOFF_FILE,
} from "../src/shared/fixture-handoff";
import { generateSpanId, generateTraceId } from "../src/shared/otel";
import {
	type CapturedTestFetch,
	TEST_FETCHES_ATTACHMENT_NAME,
} from "../src/shared/test-fetches";
import { temporaryOutputDir } from "./reporter-harness";

const nativeFetch = globalThis.fetch;
const ROOT_DIR = path.dirname(import.meta.dirname);
const THIS_FILE = "test-unit/test-fetch-capture.test.ts";

describe("test worker fetch capture", () => {
	afterEach(() => {
		resetTestFetchCaptureForTest();
		globalThis.fetch = nativeFetch;
		vi.restoreAllMocks();
	});

	it("captures fetch calls with response metadata and call-site location", async () => {
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
			new Response("{}", {
				status: 201,
				headers: {
					"cache-control": "public, max-age=31536000, immutable",
					"content-type": "application/json",
					"set-cookie": "session=secret",
				},
			}),
		);
		globalThis.fetch = fetchMock;
		const traceContext = createTraceContext();

		const response = await runWithTestFetchCapture(
			traceContext,
			async () => {
				const first = await fetch("https://api.example.com:8443/users?q=1", {
					method: "POST",
				});
				await fetch("https://api.example.com:8443/users/2");
				return first;
			},
			{ rootDir: ROOT_DIR },
		);

		expect(response.status).toBe(201);
		expect(fetchMock).toHaveBeenCalledWith(
			"https://api.example.com:8443/users?q=1",
			{ method: "POST" },
		);
		// Fetch calls are handed off to the reporter rather than pushed into fixture spans.
		expect(traceContext.spans).toEqual([]);
		expect(traceContext.testFetches).toHaveLength(2);
		const [first, second] = traceContext.testFetches!;
		expect(first).toEqual({
			spanId: expect.stringMatching(/^[0-9a-f]{16}$/),
			method: "POST",
			url: "https://api.example.com:8443/users?q=1",
			startTime: expect.any(String),
			endTime: expect.any(String),
			statusCode: 201,
			responseHeaders: {
				"cache-control": "public, max-age=31536000, immutable",
				"content-type": "application/json",
			},
			location: {
				file: THIS_FILE,
				line: expect.any(Number),
				column: expect.any(Number),
			},
		});
		expect(first).not.toHaveProperty("parentSpanId");
		expect(second.location).toEqual({
			file: THIS_FILE,
			line: first.location!.line + 3,
			column: expect.any(Number),
		});
	});

	it("records 4xx and 5xx responses", async () => {
		globalThis.fetch = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response("nope", { status: 503 }));
		const traceContext = createTraceContext();

		await runWithTestFetchCapture(traceContext, () =>
			fetch(new Request("https://api.example.com/fail")),
		);

		expect(traceContext.testFetches?.[0]).toEqual(
			expect.objectContaining({
				method: "GET",
				url: "https://api.example.com/fail",
				statusCode: 503,
			}),
		);
	});

	it("records rejected fetch calls with error details and rethrows", async () => {
		const error = new TypeError("fetch failed");
		globalThis.fetch = vi.fn<typeof fetch>().mockRejectedValue(error);
		const traceContext = createTraceContext();

		await expect(
			runWithTestFetchCapture(traceContext, () =>
				fetch("https://api.example.com/network-error"),
			),
		).rejects.toThrow(error);

		expect(traceContext.testFetches?.[0]).toEqual(
			expect.objectContaining({
				method: "GET",
				url: "https://api.example.com/network-error",
				errorType: "TypeError",
				errorMessage: "fetch failed",
				endTime: expect.any(String),
			}),
		);
		expect(traceContext.testFetches?.[0]).not.toHaveProperty("statusCode");
	});

	it("finalizes still-pending fetches as abandoned when capture ends and ignores late settlement", async () => {
		let resolveFetch!: (response: Response) => void;
		globalThis.fetch = vi.fn<typeof fetch>().mockReturnValue(
			new Promise<Response>((resolve) => {
				resolveFetch = resolve;
			}),
		);
		const traceContext = createTraceContext();
		let pending!: Promise<Response>;

		await runWithTestFetchCapture(traceContext, async () => {
			pending = fetch("https://api.example.com/slow");
		});

		expect(traceContext.testFetches).toHaveLength(1);
		expect(traceContext.testFetches[0]).toEqual(
			expect.objectContaining({
				url: "https://api.example.com/slow",
				endTime: expect.any(String),
				abandoned: true,
				errorMessage: "Fetch still pending when test ended",
			}),
		);
		expect(traceContext.testFetches[0]).not.toHaveProperty("statusCode");

		// Settling after teardown must not overwrite the finalized abandoned fetch.
		const finalizedEndTime = traceContext.testFetches[0].endTime;
		resolveFetch(new Response("ok", { status: 200 }));
		await pending;
		expect(traceContext.testFetches[0]).toEqual(
			expect.objectContaining({
				endTime: finalizedEndTime,
				abandoned: true,
				errorMessage: "Fetch still pending when test ended",
			}),
		);
		expect(traceContext.testFetches[0]).not.toHaveProperty("statusCode");
	});

	it("sends a traceparent header with the ID of the call's span when propagating", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockImplementation(async () => new Response("ok"));
		globalThis.fetch = fetchMock;
		const traceContext = createTraceContext();
		const request = new Request("https://api.example.com/request", {
			headers: { "x-from": "request" },
		});

		await runWithTestFetchCapture(
			traceContext,
			async () => {
				await fetch("https://api.example.com/none", { method: "POST" });
				await fetch("https://api.example.com/object", {
					headers: { accept: "*/*" },
				});
				await fetch("https://api.example.com/array", {
					headers: [["accept", "*/*"]],
				});
				await fetch("https://api.example.com/headers", {
					headers: new Headers({ accept: "*/*" }),
				});
				await fetch(request);
				await fetch("https://api.example.com/own", {
					headers: { Traceparent: "00-own-trace-01" },
				});
			},
			{ propagateTraceHeaders: true },
		);

		const traceparents = (traceContext.testFetches ?? []).map(
			(captured) => `00-${traceContext.traceId}-${captured.spanId}-01`,
		);
		const sent = fetchMock.mock.calls.map(([, init]) => init);
		expect(sent[0]).toEqual({
			method: "POST",
			headers: { traceparent: traceparents[0] },
		});
		expect(sent[1]?.headers).toEqual({
			accept: "*/*",
			traceparent: traceparents[1],
		});
		expect(sent[2]?.headers).toEqual([
			["accept", "*/*"],
			["traceparent", traceparents[2]],
		]);
		expect(sent[3]?.headers).toBeInstanceOf(Headers);
		expect(Object.fromEntries(sent[3]!.headers as Headers)).toEqual({
			accept: "*/*",
			traceparent: traceparents[3],
		});
		// Headers in the options replace those of the Request.
		expect(Object.fromEntries(sent[4]!.headers as Headers)).toEqual({
			"x-from": "request",
			traceparent: traceparents[4],
		});
		expect(sent[5]?.headers).toEqual({ Traceparent: "00-own-trace-01" });
		expect(new Set(traceparents).size).toBe(6);
	});

	it("does not capture fetch calls outside the active test context", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response("ok", { status: 200 }));
		globalThis.fetch = fetchMock;
		const traceContext = createTraceContext();

		await runWithTestFetchCapture(traceContext, async () => {});
		await fetch("https://api.example.com/outside");

		expect(fetchMock).toHaveBeenCalledWith(
			"https://api.example.com/outside",
			undefined,
		);
		expect(traceContext.testFetches ?? []).toEqual([]);
	});
});

describe("parseCallSiteFromStack", () => {
	it("skips Node, Playwright, playwright-opentelemetry, and third-party node_modules frames to land on user code", () => {
		const stack = [
			"Error",
			"    at patchedFetch (node:internal/fetch:10:5)",
			"    at Object.wrapper (/repo/node_modules/playwright-opentelemetry/dist/fixture.mjs:42:10)",
			"    at /repo/node_modules/@playwright/test/lib/worker.js:100:12",
			"    at /repo/node_modules/playwright-core/lib/client.js:55:8",
			"    at /repo/node_modules/playwright/lib/worker/fixtureRunner.js:90:4",
			"    at ApiClient.request (/repo/node_modules/fake-sdk/dist/index.js:14:9)",
			"    at async /repo/tests/fixtures/auth.ts:18:22",
			"    at async /repo/tests/checkout.spec.ts:44:5",
		].join("\n");

		expect(parseCallSiteFromStack(stack, "/repo/tests")).toEqual({
			file: "fixtures/auth.ts",
			line: 18,
			column: 22,
		});
	});

	it("falls back to the first third-party node_modules frame when no user frame is on the stack", () => {
		const stack = [
			"Error",
			"    at /repo/node_modules/playwright/lib/worker/fixtureRunner.js:90:4",
			"    at ApiClient.request (/repo/node_modules/fake-sdk/dist/index.js:14:9)",
		].join("\n");

		expect(parseCallSiteFromStack(stack, "/repo/tests")).toEqual({
			file: "../node_modules/fake-sdk/dist/index.js",
			line: 14,
			column: 9,
		});
	});

	it("parses anonymous CJS frames whose path contains spaces and parentheses", () => {
		const stack = [
			"Error",
			"    at /repo/dir (copy)/tests/checkout.spec.ts:27:11",
		].join("\n");

		expect(parseCallSiteFromStack(stack, "/repo/dir (copy)/tests")).toEqual({
			file: "checkout.spec.ts",
			line: 27,
			column: 11,
		});
	});

	it("parses file:// URLs and async anonymous frames", () => {
		const stack = [
			"Error",
			"    at async file:///repo/tests/seed.spec.ts:31:14",
		].join("\n");

		expect(parseCallSiteFromStack(stack, "/repo/tests")).toEqual({
			file: "seed.spec.ts",
			line: 31,
			column: 14,
		});
	});

	it("normalizes Windows paths to forward slashes relative to rootDir", () => {
		const stack = [
			"Error",
			"    at Object.seed (C:\\work\\project\\tests\\helpers\\seed.ts:12:9)",
		].join("\n");

		expect(parseCallSiteFromStack(stack, "C:\\work\\project\\tests")).toEqual({
			file: "helpers/seed.ts",
			line: 12,
			column: 9,
		});
	});

	it("ignores malformed file:// frames and returns undefined when no user frame matches", () => {
		const stack = [
			"Error",
			"    at eval (<anonymous>)",
			"    at async file://%ZZ/invalid.ts:1:1",
			"    at node:internal/modules/run_main:10:1",
		].join("\n");

		expect(parseCallSiteFromStack(stack, "/repo/tests")).toBeUndefined();
	});
});

describe("test fetch handoff", () => {
	const fetches: CapturedTestFetch[] = [
		{
			spanId: "00f067aa0ba902b7",
			method: "GET",
			url: "https://api.example.com/data",
			startTime: "2026-11-23T10:00:00.000Z",
			endTime: "2026-11-23T10:00:00.050Z",
			statusCode: 200,
		},
	];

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
			TEST_FETCHES_HANDOFF_FILE,
		);
	}

	it("writes test fetches to the attempt handoff directory", async () => {
		const { outputDir, testInfo } = createTestInfo();

		await handOffTestFetches(
			fetches,
			resolvePlaywrightOpentelemetryConfig({ storeTraceZip: true }),
			{ trace: "on", testInfo: testInfo as never },
		);

		expect(
			JSON.parse(await fs.readFile(handoffFile(outputDir), "utf-8")),
		).toEqual({ fetches });
		expect(testInfo.attach).not.toHaveBeenCalled();
	});

	it("attaches test fetches with attachFixtureData", async () => {
		const { outputDir, testInfo } = createTestInfo();

		await handOffTestFetches(
			fetches,
			resolvePlaywrightOpentelemetryConfig({
				storeTraceZip: true,
				attachFixtureData: true,
			}),
			{ trace: "on", testInfo: testInfo as never },
		);

		expect(testInfo.attach).toHaveBeenCalledWith(TEST_FETCHES_ATTACHMENT_NAME, {
			body: JSON.stringify({ fetches }),
			contentType: "application/json",
		});
		expect(existsSync(handoffFile(outputDir))).toBe(false);
	});

	it("skips handoff when a test is not retained or made no fetch calls", async () => {
		const config = resolvePlaywrightOpentelemetryConfig({
			storeTraceZip: true,
			attachFixtureData: true,
		});
		const passed = createTestInfo("passed");
		await handOffTestFetches(fetches, config, {
			trace: "retain-on-failure",
			testInfo: passed.testInfo as never,
		});
		const withoutFetches = createTestInfo();
		await handOffTestFetches([], config, {
			trace: "on",
			testInfo: withoutFetches.testInfo as never,
		});

		expect(passed.testInfo.attach).not.toHaveBeenCalled();
		expect(withoutFetches.testInfo.attach).not.toHaveBeenCalled();

		const failed = createTestInfo("failed");
		await handOffTestFetches(fetches, config, {
			trace: "retain-on-failure",
			testInfo: failed.testInfo as never,
		});
		expect(failed.testInfo.attach).toHaveBeenCalled();
	});

	it("warns instead of failing the test when fetch handoff cannot be stored", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { testInfo } = createTestInfo();
		testInfo.attach.mockRejectedValue(new Error("disk full"));

		await handOffTestFetches(
			fetches,
			resolvePlaywrightOpentelemetryConfig({
				storeTraceZip: true,
				attachFixtureData: true,
			}),
			{ trace: "on", testInfo: testInfo as never },
		);

		expect(warn).toHaveBeenCalledWith(
			"Failed to store test fetch spans: disk full",
		);
		warn.mockRestore();
	});
});

function createTraceContext(): TestTraceContext {
	return {
		traceId: generateTraceId(),
		rootSpanId: generateSpanId(),
		spans: [],
		requestContexts: new WeakMap(),
		testFetches: [],
		addSpan(span) {
			this.spans.push(span);
		},
	};
}
