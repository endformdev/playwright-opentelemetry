import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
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
	// Override playwrightOpentelemetry because it tears down after testTraceContext flushes spans.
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

test("captures failed requests, console errors, page errors, and SPA routes in a second tab and a popup", async ({
	page,
	context,
	testTraceContext,
	assertFlushedSpans,
}) => {
	const receivedTraceparents = new Map<string, string | string[] | undefined>();
	const server = await startFixtureServer(receivedTraceparents);
	try {
		const baseUrl = serverBaseUrl(server);
		await page.goto(`${baseUrl}/main`);

		// 1. Second tab via context.newPage()
		const tab2 = await context.newPage();
		const tab2Error = tab2.waitForEvent("pageerror");
		await tab2.goto(`${baseUrl}/tab-2`);
		const tab2Status = await tab2.evaluate(async () => {
			console.error("tab-2 console error");
			const res = await fetch("/api/tab-2-missing");
			setTimeout(() => {
				throw new Error("tab-2 page error");
			}, 0);
			return res.status;
		});
		expect(tab2Status).toBe(404);
		await tab2Error;

		await tab2.evaluate(() => {
			(
				globalThis as unknown as {
					history: {
						pushState(data: unknown, unused: string, url: string): void;
					};
				}
			).history.pushState({}, "", "/tab-2/route");
		});
		await expect(tab2).toHaveURL(`${baseUrl}/tab-2/route`);

		// 2. Popup opened from main page with immediate startup console error,
		// page error, 404 fetch, and an unconsumed no-store POST flushed on close.
		const popupPromise = page.waitForEvent("popup");
		await page.click("#open-popup");
		const popup = await popupPromise;
		await popup.waitForSelector("#popup-ready");
		await expect
			.poll(() =>
				testTraceContext.spans.some(
					(span) => span.attributes["url.path"] === "/api/popup-missing",
				),
			)
			.toBe(true);
		await popup.close();

		// 3. Popup opened via <a target="_blank">
		const blankTargetPromise = page.waitForEvent("popup");
		await page.click("#open-blank-target");
		const blankTarget = await blankTargetPromise;
		await blankTarget.waitForSelector("#blank-target-ready");
		await expect
			.poll(() =>
				testTraceContext.spans.some(
					(span) => span.attributes["url.path"] === "/api/blank-target-missing",
				),
			)
			.toBe(true);
		await blankTarget.close();

		assertFlushedSpans((spans) => {
			const mainPageSpan = spans.find(
				(span) =>
					span.name === "browser.page" &&
					span.attributes["url.path"] === "/main",
			);
			const tab2PageSpan = spans.find(
				(span) =>
					span.name === "browser.page" &&
					span.attributes["url.path"] === "/tab-2",
			);
			const tab2RouteSpan = spans.find(
				(span) =>
					span.name === "browser.route" &&
					span.attributes["url.path"] === "/tab-2/route",
			);
			const popupPageSpan = spans.find(
				(span) =>
					span.name === "browser.page" &&
					span.attributes["url.path"] === "/popup",
			);
			const blankTargetPageSpan = spans.find(
				(span) =>
					span.name === "browser.page" &&
					span.attributes["url.path"] === "/blank-target",
			);

			expect(mainPageSpan).toBeDefined();
			expect(tab2PageSpan).toBeDefined();
			expect(tab2RouteSpan).toBeDefined();
			expect(popupPageSpan).toBeDefined();
			expect(blankTargetPageSpan).toBeDefined();

			// Distinct page IDs and properly closed page spans.
			expect(
				new Set([
					mainPageSpan?.attributes["browser.page.id"],
					tab2PageSpan?.attributes["browser.page.id"],
					popupPageSpan?.attributes["browser.page.id"],
					blankTargetPageSpan?.attributes["browser.page.id"],
				]).size,
			).toBe(4);
			expect(
				Date.parse(tab2PageSpan!.endTime) - Date.parse(tab2PageSpan!.startTime),
			).toBeGreaterThan(0);
			expect(
				Date.parse(popupPageSpan!.endTime) -
					Date.parse(popupPageSpan!.startTime),
			).toBeGreaterThan(0);
			expect(tab2RouteSpan?.parentSpanId).toBe(tab2PageSpan?.spanId);

			// Tab 2: 404 request, traceparent, console error (once), page error (once).
			const tab2Missing = spans.find(
				(span) => span.attributes["url.path"] === "/api/tab-2-missing",
			);
			expect(tab2Missing).toEqual(
				expect.objectContaining({
					name: "HTTP GET",
					parentSpanId: tab2PageSpan?.spanId,
					status: { code: 2 },
					attributes: expect.objectContaining({
						"http.response.status_code": 404,
						"error.type": "404",
					}),
				}),
			);
			expect(receivedTraceparents.get("/api/tab-2-missing")).toBe(
				`00-${testTraceContext.traceId}-${tab2Missing?.spanId}-01`,
			);

			const tab2ConsoleErrors = tab2PageSpan!.events.filter(
				(event) =>
					event.name === "log" &&
					event.attributes?.message === "tab-2 console error",
			);
			expect(tab2ConsoleErrors).toHaveLength(1);
			expect(tab2ConsoleErrors[0].attributes).toEqual(
				expect.objectContaining({
					"browser.console.type": "error",
					"severity.text": "ERROR",
				}),
			);

			const tab2PageErrors = tab2PageSpan!.events.filter(
				(event) =>
					event.name === "exception" &&
					event.attributes?.["exception.message"] === "tab-2 page error",
			);
			expect(tab2PageErrors).toHaveLength(1);

			// Popup: document request parented to popup page span (with backdated
			// startTime), 404 request, traceparent, no-store POST, early startup
			// console error (once), page error (once).
			const popupDocRequest = spans.find(
				(span) =>
					span.name === "HTTP GET" && span.attributes["url.path"] === "/popup",
			);
			expect(popupDocRequest).toEqual(
				expect.objectContaining({
					parentSpanId: popupPageSpan?.spanId,
					attributes: expect.objectContaining({
						"http.response.status_code": 200,
						"browser.request.route_association": "active-page",
					}),
				}),
			);
			expect(Date.parse(popupPageSpan!.startTime)).toBeLessThanOrEqual(
				Date.parse(popupDocRequest!.startTime),
			);

			const popupMissing = spans.find(
				(span) => span.attributes["url.path"] === "/api/popup-missing",
			);
			expect(popupMissing).toEqual(
				expect.objectContaining({
					name: "HTTP GET",
					parentSpanId: popupPageSpan?.spanId,
					status: { code: 2 },
					attributes: expect.objectContaining({
						"http.response.status_code": 404,
						"error.type": "404",
					}),
				}),
			);
			expect(receivedTraceparents.get("/api/popup-missing")).toBe(
				`00-${testTraceContext.traceId}-${popupMissing?.spanId}-01`,
			);

			const popupUnconsumed = spans.filter(
				(span) => span.attributes["url.path"] === "/api/popup-no-store",
			);
			expect(popupUnconsumed).toHaveLength(1);
			expect(popupUnconsumed[0].attributes).toEqual(
				expect.objectContaining({
					"http.request.method": "POST",
					"http.response.status_code": 200,
					"http.response.header.cache-control": ["no-store"],
				}),
			);

			const popupConsoleErrors = popupPageSpan!.events.filter(
				(event) =>
					event.name === "log" &&
					event.attributes?.message === "popup console error",
			);
			expect(popupConsoleErrors).toHaveLength(1);

			const popupPageErrors = popupPageSpan!.events.filter(
				(event) =>
					event.name === "exception" &&
					event.attributes?.["exception.message"] === "popup page error",
			);
			expect(popupPageErrors).toHaveLength(1);

			// target="_blank": document request, 404 fetch, console error, page error.
			const blankTargetDocRequest = spans.find(
				(span) =>
					span.name === "HTTP GET" &&
					span.attributes["url.path"] === "/blank-target",
			);
			expect(blankTargetDocRequest).toEqual(
				expect.objectContaining({
					parentSpanId: blankTargetPageSpan?.spanId,
					attributes: expect.objectContaining({
						"http.response.status_code": 200,
						"browser.request.route_association": "active-page",
					}),
				}),
			);
			expect(Date.parse(blankTargetPageSpan!.startTime)).toBeLessThanOrEqual(
				Date.parse(blankTargetDocRequest!.startTime),
			);
			const blankTargetMissing = spans.find(
				(span) => span.attributes["url.path"] === "/api/blank-target-missing",
			);
			expect(blankTargetMissing).toEqual(
				expect.objectContaining({
					name: "HTTP GET",
					parentSpanId: blankTargetPageSpan?.spanId,
					status: { code: 2 },
					attributes: expect.objectContaining({
						"http.response.status_code": 404,
						"error.type": "404",
					}),
				}),
			);
			expect(
				blankTargetPageSpan!.events.filter(
					(event) =>
						event.name === "log" &&
						event.attributes?.message === "blank-target console error",
				),
			).toHaveLength(1);
			expect(
				blankTargetPageSpan!.events.filter(
					(event) =>
						event.name === "exception" &&
						event.attributes?.["exception.message"] ===
							"blank-target page error",
				),
			).toHaveLength(1);
		});
	} finally {
		await closeServer(server);
	}
});

test("captures failed requests, console errors, page errors, and traceparent in browser.newContext()", async ({
	browser,
	testTraceContext,
	assertFlushedSpans,
}) => {
	const receivedTraceparents = new Map<string, string | string[] | undefined>();
	const server = await startFixtureServer(receivedTraceparents);
	const customContext = await browser.newContext();
	try {
		const baseUrl = serverBaseUrl(server);
		const customPage = await customContext.newPage();
		const pageErrorPromise = customPage.waitForEvent("pageerror");

		await customPage.goto(`${baseUrl}/custom-context`);
		const status = await customPage.evaluate(async () => {
			console.error("custom-context console error");
			const res = await fetch("/api/context-missing");
			setTimeout(() => {
				throw new Error("custom-context page error");
			}, 0);
			return res.status;
		});
		expect(status).toBe(404);
		await pageErrorPromise;

		assertFlushedSpans((spans) => {
			const pageSpan = spans.find(
				(span) =>
					span.name === "browser.page" &&
					span.attributes["url.path"] === "/custom-context",
			);
			expect(pageSpan).toBeDefined();
			expect(
				Date.parse(pageSpan!.endTime) - Date.parse(pageSpan!.startTime),
			).toBeGreaterThan(0);

			const missingRequest = spans.find(
				(span) => span.attributes["url.path"] === "/api/context-missing",
			);
			expect(missingRequest).toEqual(
				expect.objectContaining({
					name: "HTTP GET",
					parentSpanId: pageSpan?.spanId,
					status: { code: 2 },
					attributes: expect.objectContaining({
						"http.response.status_code": 404,
						"error.type": "404",
					}),
				}),
			);
			expect(receivedTraceparents.get("/api/context-missing")).toBe(
				`00-${testTraceContext.traceId}-${missingRequest?.spanId}-01`,
			);

			const consoleErrors = pageSpan!.events.filter(
				(event) =>
					event.name === "log" &&
					event.attributes?.message === "custom-context console error",
			);
			expect(consoleErrors).toHaveLength(1);

			const pageErrors = pageSpan!.events.filter(
				(event) =>
					event.name === "exception" &&
					event.attributes?.["exception.message"] ===
						"custom-context page error",
			);
			expect(pageErrors).toHaveLength(1);
		});
	} finally {
		await customContext.close();
		await closeServer(server);
	}
});

test.describe.serial("beforeAll shared browser.newPage() context", () => {
	let server: Server;
	let sharedPage: Page;
	const receivedTraceparents = new Map<string, string | string[] | undefined>();

	test.beforeAll(async ({ browser }) => {
		server = await startFixtureServer(receivedTraceparents);
		sharedPage = await browser.newPage();
		await sharedPage.goto(`${serverBaseUrl(server)}/shared-before-all`);
	});

	test.afterAll(async () => {
		await sharedPage?.context().close();
		if (server) {
			await closeServer(server);
		}
	});

	for (const step of ["first", "second"] as const) {
		test(`captures activity in ${step} serial test on a beforeAll page`, async ({
			testTraceContext,
			assertFlushedSpans,
		}) => {
			const pageErrorPromise = sharedPage.waitForEvent("pageerror");
			const status = await sharedPage.evaluate(async (label) => {
				console.error(`beforeAll ${label} console error`);
				const res = await fetch(`/api/before-all-${label}-missing`);
				setTimeout(() => {
					throw new Error(`beforeAll ${label} page error`);
				}, 0);
				return res.status;
			}, step);
			expect(status).toBe(404);
			await pageErrorPromise;

			assertFlushedSpans((spans) => {
				const pageSpan = spans.find(
					(span) =>
						span.name === "browser.page" &&
						span.attributes["url.path"] === "/shared-before-all",
				);
				expect(pageSpan).toBeDefined();

				const missing = spans.find(
					(span) =>
						span.attributes["url.path"] === `/api/before-all-${step}-missing`,
				);
				expect(missing).toEqual(
					expect.objectContaining({
						name: "HTTP GET",
						parentSpanId: pageSpan?.spanId,
						status: { code: 2 },
						attributes: expect.objectContaining({
							"http.response.status_code": 404,
							"error.type": "404",
						}),
					}),
				);
				expect(
					receivedTraceparents.get(`/api/before-all-${step}-missing`),
				).toBe(`00-${testTraceContext.traceId}-${missing?.spanId}-01`);

				expect(
					pageSpan!.events.filter(
						(event) =>
							event.name === "log" &&
							event.attributes?.message === `beforeAll ${step} console error`,
					),
				).toHaveLength(1);
				expect(
					pageSpan!.events.filter(
						(event) =>
							event.name === "exception" &&
							event.attributes?.["exception.message"] ===
								`beforeAll ${step} page error`,
					),
				).toHaveLength(1);
			});
		});
	}
});

function startFixtureServer(
	receivedTraceparents: Map<string, string | string[] | undefined>,
): Promise<Server> {
	const server = createServer((request, response) => {
		const urlPath = request.url ?? "/";
		receivedTraceparents.set(urlPath, request.headers.traceparent);

		if (urlPath === "/main") {
			response.writeHead(200, { "content-type": "text/html" });
			response.end(
				'<!doctype html><body><button id="open-popup" onclick="window.open(\'/popup\')">Open popup</button><a id="open-blank-target" href="/blank-target" target="_blank">Open blank target</a></body>',
			);
			return;
		}

		if (
			urlPath === "/tab-2" ||
			urlPath === "/custom-context" ||
			urlPath === "/shared-before-all"
		) {
			response.writeHead(200, { "content-type": "text/html" });
			response.end(`<!doctype html><body><h1>${urlPath}</h1></body>`);
			return;
		}

		if (urlPath === "/blank-target") {
			response.writeHead(200, { "content-type": "text/html" });
			response.end(`<!doctype html><body><script>
				console.error("blank-target console error");
				setTimeout(() => { throw new Error("blank-target page error"); }, 0);
				fetch("/api/blank-target-missing").then((r) => r.text()).then(() => {
					const el = document.createElement("div");
					el.id = "blank-target-ready";
					el.textContent = "ready";
					document.body.appendChild(el);
				});
			</script></body>`);
			return;
		}

		if (urlPath === "/popup") {
			response.writeHead(200, { "content-type": "text/html" });
			response.end(`<!doctype html><body><script>
				console.error("popup console error");
				setTimeout(() => { throw new Error("popup page error"); }, 0);
				Promise.all([
					fetch("/api/popup-missing").then((r) => r.text()),
					fetch("/api/popup-no-store", { method: "POST" }).then((r) => {
						window.__unconsumedPopupRes = r;
					}),
				]).then(() => {
					const el = document.createElement("div");
					el.id = "popup-ready";
					el.textContent = "ready";
					document.body.appendChild(el);
				});
			</script></body>`);
			return;
		}

		if (urlPath === "/api/popup-no-store") {
			response.writeHead(200, {
				"content-type": "application/json",
				"cache-control": "no-store",
			});
			response.end('{"ok":true}');
			return;
		}

		response.writeHead(404, { "content-type": "application/json" });
		response.end('{"error":"not found"}');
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
		server.closeAllConnections();
	});
}
