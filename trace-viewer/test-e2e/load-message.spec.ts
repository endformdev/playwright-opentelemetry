import { randomUUID } from "node:crypto";
import {
	type APIRequestContext,
	expect,
	type FrameLocator,
	type Page,
	test,
} from "@playwright/test";
import {
	StepViewerComponent,
	TimelineRulerComponent,
	TRACE_API_URL,
	WRANGLER_VIEWER_URL,
} from "./page-objects/trace-viewer-page";
import { createScreenshotsZipFromOffsets } from "./screenshot-zip";
import { TraceDataBuilder } from "./test-data-builder";

const ONE_HOUR_MS = 60 * 60 * 1000;
const SCREENSHOT_OFFSETS_MS = [100, 600, 1100, 1600];

/** A 2s test of two steps, with a screenshot every half second. */
async function createTrace(
	request: APIRequestContext,
	steps: [string, string],
	testStartTime: number,
) {
	const traceId = randomUUID().replaceAll("-", "");
	const builder = new TraceDataBuilder(traceId, testStartTime).addTestSpan(
		steps.join(", then "),
		2000,
	);
	const first = builder.addStepSpanAndGetId(steps[0], 800, {
		startOffsetMs: 100,
	});
	builder.addStepSpanAndGetId(steps[1], 800, { startOffsetMs: 1000 });
	await builder.send(request);

	const zip = await createScreenshotsZipFromOffsets({
		testStartTime,
		screenshotOffsetsMs: SCREENSHOT_OFFSETS_MS,
	});
	const upload = await request.put(
		`${TRACE_API_URL}/playwright-otel-reporter/v1/screenshots.zip`,
		{
			data: Buffer.from(await zip.arrayBuffer()),
			headers: { "Content-Type": "application/zip", "X-Trace-Id": traceId },
		},
	);
	expect(upload.ok()).toBeTruthy();
	return {
		first,
		source: `${TRACE_API_URL}/playwright-otel-trace-viewer/v1/${traceId}`,
		/** When each of the trace's screenshots was taken */
		screenshotTimes: SCREENSHOT_OFFSETS_MS.map((offsetMs) =>
			String(testStartTime + offsetMs),
		),
	};
}

/** Embeds the viewer as a page with a player of its own does. */
async function embedViewer(page: Page, query: string): Promise<FrameLocator> {
	await page.setViewportSize({ width: 1440, height: 1000 });
	await page.setContent(
		`<iframe src="${WRANGLER_VIEWER_URL}/?${query}" style="width:1400px;height:950px;border:0"></iframe>`,
	);
	return page.frameLocator("iframe");
}

/** Posts a load message to the embedded viewer, as its embedding page. */
async function postLoadMessage(page: Page, search: URLSearchParams) {
	await page.evaluate(
		({ search, targetOrigin }) => {
			const frame = document.querySelector("iframe");
			frame?.contentWindow?.postMessage(
				{ type: "trace-viewer:load", search },
				targetOrigin,
			);
		},
		{ search: search.toString(), targetOrigin: WRANGLER_VIEWER_URL },
	);
}

test("an embedding page replaces the trace on show with a message", async ({
	page,
	request,
}) => {
	const now = Date.now();
	const shop = await createTrace(
		request,
		["Open the shop", "Add to cart"],
		now,
	);
	const checkout = await createTrace(
		request,
		["Check out", "See receipt"],
		now + ONE_HOUR_MS,
	);
	const lastPassing = await createTrace(
		request,
		["Check out", "See receipt"],
		now - ONE_HOUR_MS,
	);
	const frame = await embedViewer(
		page,
		new URLSearchParams({
			traceSource: shop.source,
			traceToken: "shop-token",
			highlight: `span:${shop.first}~label:Opens the shop`,
			view: "player",
			action: "expand",
		}).toString(),
	);
	const stepViewer = new StepViewerComponent(frame);
	const ruler = new TimelineRulerComponent(page, frame);

	await expect(ruler.markers).toHaveText("Opens the shop", { timeout: 10000 });
	await expect(stepViewer.stepTitle).toHaveText("Open the shop");
	// Gone if the viewer loads again rather than swapping the trace
	await frame
		.locator("body")
		.evaluate(() => Object.assign(window, { loadedOnce: true }));

	await test.step("A message shows another trace, with its comparison and highlights", async () => {
		await postLoadMessage(
			page,
			new URLSearchParams({
				traceSource: checkout.source,
				traceToken: "checkout-token",
				compareSource: lastPassing.source,
				compareToken: "last-passing-token",
				compareLabel: "Last passing run",
				highlight: `span:${checkout.first}~label:Checks out`,
				// How the viewer looks stays as its URL set it
				view: "full",
			}),
		);

		await expect(ruler.markers).toHaveText("Checks out");
		await expect(stepViewer.stepTitle).toHaveText("Check out");
		await expect(stepViewer.screenshot).toHaveAttribute(
			"data-screenshot-timestamp",
			new RegExp(`^(${checkout.screenshotTimes.join("|")})$`),
		);
		await expect(stepViewer.comparison).toContainText("Last passing run");
		await expect(stepViewer.comparisonScreenshot).toBeVisible();
		await expect(stepViewer.expandButton).toBeVisible();
		await expect(
			frame.getByRole("region", { name: "Steps Timeline" }),
		).toHaveCount(0);
	});

	await test.step("The viewer didn't load again, and its URL names the trace on show", async () => {
		const { loadedOnce, search, historyLength } = await frame
			.locator("body")
			.evaluate(() => ({
				loadedOnce: (window as { loadedOnce?: boolean }).loadedOnce,
				search: window.location.search,
				historyLength: window.history.length,
			}));
		expect(loadedOnce).toBe(true);
		expect(historyLength).toBe(1);
		const params = new URLSearchParams(search);
		expect(Object.fromEntries(params)).toEqual({
			traceSource: checkout.source,
			traceToken: "checkout-token",
			compareSource: lastPassing.source,
			compareToken: "last-passing-token",
			compareLabel: "Last passing run",
			highlight: `span:${checkout.first}~label:Checks out`,
			view: "player",
			action: "expand",
		});
	});

	await test.step("Another message without a comparison leaves it out", async () => {
		await postLoadMessage(
			page,
			new URLSearchParams({
				traceSource: shop.source,
				traceToken: "shop-token",
			}),
		);

		await expect(stepViewer.stepTitle).toHaveText("Open the shop");
		await expect(stepViewer.screenshot).toHaveAttribute(
			"data-screenshot-timestamp",
			new RegExp(`^(${shop.screenshotTimes.join("|")})$`),
		);
		await expect(stepViewer.comparison).toHaveCount(0);
		await expect(ruler.markers).toHaveCount(0);
	});
});
