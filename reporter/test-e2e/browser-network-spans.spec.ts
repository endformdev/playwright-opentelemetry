import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { expect } from "@playwright/test";
import { test as base } from "../dist/fixture.mjs";
import type { PlaywrightOtelFixtureSpansAttachment } from "../src/fixture/trace-context";
import {
	FIXTURE_SPANS_HANDOFF_FILE,
	fixtureHandoffDir,
} from "../src/shared/fixture-handoff";

type FlushedSpan = PlaywrightOtelFixtureSpansAttachment["spans"][number];
type FlushedSpanAssertion = (spans: FlushedSpan[]) => void;

const test = base.extend<{
	flushedSpanChecks: FlushedSpanAssertion[];
	assertFlushedSpans: (check: FlushedSpanAssertion) => void;
}>({
	// oxlint-disable-next-line no-empty-pattern -- Playwright requires an object pattern for fixture dependencies
	flushedSpanChecks: async ({}, use) => {
		await use([]);
	},
	playwrightOpentelemetry: async (
		{ playwrightOpentelemetry, flushedSpanChecks },
		use,
		testInfo,
	) => {
		await use(playwrightOpentelemetry);
		if (flushedSpanChecks.length === 0) {
			return;
		}
		const spansPath = path.join(
			fixtureHandoffDir(
				testInfo.project.outputDir,
				testInfo.testId,
				testInfo.retry,
			),
			FIXTURE_SPANS_HANDOFF_FILE,
		);
		const raw = await fs.readFile(spansPath, "utf-8");
		const parsed = JSON.parse(raw) as PlaywrightOtelFixtureSpansAttachment;
		for (const check of flushedSpanChecks) {
			check(parsed.spans);
		}
	},
	assertFlushedSpans: async ({ flushedSpanChecks }, use) => {
		await use((check) => {
			flushedSpanChecks.push(check);
		});
	},
});

test("flushes unconsumed Cache-Control: no-store fetch spans on final page teardown without duplicating completed requests", async ({
	page,
	testTraceContext,
	assertFlushedSpans,
}) => {
	const server = await startFixtureServer();
	try {
		const baseUrl = serverBaseUrl(server);
		await page.goto(`${baseUrl}/`);

		// Normal request whose body is consumed (requestfinished fires before teardown).
		const consumedText = await page.evaluate(async () => {
			const res = await fetch("/api/consumed");
			return res.text();
		});
		expect(consumedText).toBe('{"consumed":true}');
		await expect
			.poll(() =>
				testTraceContext.spans.filter(
					(span) => span.attributes["url.path"] === "/api/consumed",
				),
			)
			.toHaveLength(1);

		const unconsumedStatus = await page.evaluate(async () => {
			const res = await fetch("/api/no-store-mutation", { method: "POST" });
			if (!res.ok) {
				throw new Error(`Unexpected status ${res.status}`);
			}
			// Keep the unconsumed Response alive so Chromium does not drain it on GC
			// before teardown, matching app code that checks res.ok without reading body.
			(globalThis as Record<string, unknown>).__unconsumedResponse = res;
			return res.status;
		});
		expect(unconsumedStatus).toBe(200);

		assertFlushedSpans((spans) => {
			const unconsumedSpans = spans.filter(
				(span) => span.attributes["url.path"] === "/api/no-store-mutation",
			);
			expect(unconsumedSpans).toHaveLength(1);
			expect(unconsumedSpans[0]).toEqual(
				expect.objectContaining({
					name: "HTTP POST",
					attributes: expect.objectContaining({
						"http.request.method": "POST",
						"url.full": `${baseUrl}/api/no-store-mutation`,
						"url.path": "/api/no-store-mutation",
						"http.response.status_code": 200,
						"http.resource.type": "fetch",
						"http.response.header.cache-control": ["no-store"],
					}),
				}),
			);
			expect(Date.parse(unconsumedSpans[0].endTime)).toBeGreaterThanOrEqual(
				Date.parse(unconsumedSpans[0].startTime),
			);

			const consumedSpans = spans.filter(
				(span) => span.attributes["url.path"] === "/api/consumed",
			);
			expect(consumedSpans).toHaveLength(1);
			expect(consumedSpans[0].attributes).toEqual(
				expect.objectContaining({
					"http.request.method": "GET",
					"http.response.status_code": 200,
					"http.resource.type": "fetch",
				}),
			);
		});
	} finally {
		await closeServer(server);
	}
});

test("flushes unconsumed no-store fetch spans when page.close() is called mid-test without duplicates", async ({
	page,
	assertFlushedSpans,
}) => {
	const server = await startFixtureServer();
	try {
		const baseUrl = serverBaseUrl(server);
		await page.goto(`${baseUrl}/`);

		const status = await page.evaluate(async () => {
			const res = await fetch("/api/no-store-mutation", { method: "POST" });
			(globalThis as Record<string, unknown>).__unconsumedResponse = res;
			return res.status;
		});
		expect(status).toBe(200);

		await page.close();

		assertFlushedSpans((spans) => {
			const matching = spans.filter(
				(span) => span.attributes["url.path"] === "/api/no-store-mutation",
			);
			expect(matching).toHaveLength(1);
			expect(matching[0].attributes).toEqual(
				expect.objectContaining({
					"http.request.method": "POST",
					"url.full": `${baseUrl}/api/no-store-mutation`,
					"http.response.status_code": 200,
					"http.resource.type": "fetch",
				}),
			);
		});
	} finally {
		await closeServer(server);
	}
});

test("uses Playwright resourceType for sendBeacon and 204 No Content fetch requests", async ({
	page,
	assertFlushedSpans,
}) => {
	const server = await startFixtureServer();
	try {
		const baseUrl = serverBaseUrl(server);
		await page.goto(`${baseUrl}/`);

		const beaconTextResponse = page.waitForResponse("**/api/beacon-text");
		const beacon204Response = page.waitForResponse("**/api/beacon-204");
		const noContentFetchStatus = await page.evaluate(async () => {
			const browserNavigator = navigator as unknown as {
				sendBeacon(url: string, data?: string): boolean;
			};
			const sentText = browserNavigator.sendBeacon(
				"/api/beacon-text",
				"ping-text",
			);
			const sent204 = browserNavigator.sendBeacon(
				"/api/beacon-204",
				"ping-204",
			);
			if (!sentText || !sent204) {
				throw new Error("sendBeacon returned false");
			}
			const res = await fetch("/api/no-content", { method: "DELETE" });
			return res.status;
		});
		expect(noContentFetchStatus).toBe(204);
		await Promise.all([beaconTextResponse, beacon204Response]);

		assertFlushedSpans((spans) => {
			const byPath = (urlPath: string) =>
				spans.filter((span) => span.attributes["url.path"] === urlPath);

			const beaconTextSpans = byPath("/api/beacon-text");
			expect(beaconTextSpans).toHaveLength(1);
			expect(beaconTextSpans[0].attributes).toEqual(
				expect.objectContaining({
					"http.request.method": "POST",
					"http.response.status_code": 200,
					"http.resource.type": "ping",
				}),
			);

			const beacon204Spans = byPath("/api/beacon-204");
			expect(beacon204Spans).toHaveLength(1);
			expect(beacon204Spans[0].attributes).toEqual(
				expect.objectContaining({
					"http.request.method": "POST",
					"http.response.status_code": 204,
					"http.resource.type": "ping",
				}),
			);

			const noContentSpans = byPath("/api/no-content");
			expect(noContentSpans).toHaveLength(1);
			expect(noContentSpans[0].attributes).toEqual(
				expect.objectContaining({
					"http.request.method": "DELETE",
					"http.response.status_code": 204,
					"http.resource.type": "fetch",
				}),
			);
			expect(noContentSpans[0].attributes).not.toHaveProperty(
				"http.response.header.content-type",
			);
		});
	} finally {
		await closeServer(server);
	}
});

function startFixtureServer(): Promise<Server> {
	const server = createServer((request, response) => {
		if (request.url === "/") {
			response.writeHead(200, { "content-type": "text/html" });
			response.end("<body>Network spans test</body>");
			return;
		}

		if (request.url === "/api/consumed") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end('{"consumed":true}');
			return;
		}

		if (request.url === "/api/no-store-mutation") {
			response.writeHead(200, {
				"content-type": "application/json",
				"cache-control": "no-store",
			});
			response.end(JSON.stringify({ ok: true, payload: "x".repeat(4096) }));
			return;
		}

		if (request.url === "/api/beacon-text") {
			response.writeHead(200, { "content-type": "text/plain" });
			response.end("ok");
			return;
		}

		if (request.url === "/api/beacon-204") {
			response.writeHead(204);
			response.end();
			return;
		}

		if (request.url === "/api/no-content") {
			response.writeHead(204);
			response.end();
			return;
		}

		response.writeHead(404);
		response.end();
	});

	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve(server);
		});
	});
}

function serverBaseUrl(server: Server): string {
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Fixture server did not bind to a TCP port");
	}
	return `http://127.0.0.1:${address.port}`;
}

function closeServer(server: Server): Promise<void> {
	return new Promise((resolve, reject) => {
		server.close((error) => {
			if (error) {
				reject(error);
				return;
			}
			resolve();
		});
	});
}
