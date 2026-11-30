import { expect, type Locator, type Page, test } from "@playwright/test";
import {
	TRACE_API_URL,
	TraceViewerPage,
} from "./page-objects/trace-viewer-page";

const TRACE_URL = `${TRACE_API_URL}/fixtures/browser-page-spans-trace.zip`;
const TEST_NAME = "playwright.dev browser page navigation trace";

async function openTrace(page: Page, theme?: string): Promise<TraceViewerPage> {
	const query = new URLSearchParams({ traceSource: TRACE_URL });
	if (theme) query.set("theme", theme);
	await page.goto(`/?${query.toString()}`);

	const viewer = new TraceViewerPage(page);
	await expect(viewer.header.testName).toHaveText(TEST_NAME);
	return viewer;
}

/**
 * How bright an element's background and its text are, from 0 (black) to 255
 * (white). Painted to a canvas, which reads any CSS colour as RGB.
 */
function brightness(
	locator: Locator,
): Promise<{ background: number; text: number }> {
	return locator.evaluate((element) => {
		const context = document.createElement("canvas").getContext("2d");
		if (!context) throw new Error("No 2d canvas context");
		const brightnessOf = (color: string) => {
			context.fillStyle = color;
			context.fillRect(0, 0, 1, 1);
			const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
			return Math.round((red + green + blue) / 3);
		};
		const style = getComputedStyle(element);
		return {
			background: brightnessOf(style.backgroundColor),
			text: brightnessOf(style.color),
		};
	});
}

/** The viewer's panels are white, with dark text on them. */
async function expectLight(viewer: TraceViewerPage): Promise<void> {
	await expect
		.poll(async () => (await brightness(viewer.root)).background)
		.toBeGreaterThan(230);
	expect((await brightness(viewer.root)).text).toBeLessThan(60);
}

/** The viewer's panels are dark, with white text on them. */
async function expectDark(viewer: TraceViewerPage): Promise<void> {
	await expect
		.poll(async () => (await brightness(viewer.root)).background)
		.toBeLessThan(60);
	expect((await brightness(viewer.root)).text).toBeGreaterThan(230);
}

test("is light or dark with the system setting", async ({ page }) => {
	await page.emulateMedia({ colorScheme: "light" });
	const viewer = await openTrace(page);
	await expectLight(viewer);

	// Changing the system setting changes the viewer in place.
	await page.emulateMedia({ colorScheme: "dark" });
	await expectDark(viewer);
});

test("the load form is light or dark with the system setting", async ({
	page,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.goto("/");

	const heading = page.getByText("Load a Playwright OpenTelemetry trace");
	await expect(heading).toBeVisible();
	expect((await brightness(heading)).text).toBeGreaterThan(230);
	expect(
		(await brightness(page.locator("#root > div"))).background,
	).toBeLessThan(60);
});

test.describe("with a theme query parameter", () => {
	test("stays light on a dark system", async ({ page }) => {
		await page.emulateMedia({ colorScheme: "dark" });
		const viewer = await openTrace(page, "light");
		await expectLight(viewer);
	});

	test("stays dark on a light system", async ({ page }) => {
		await page.emulateMedia({ colorScheme: "light" });
		const viewer = await openTrace(page, "dark");
		await expectDark(viewer);
	});

	test("follows the system for a theme it doesn't know", async ({ page }) => {
		await page.emulateMedia({ colorScheme: "dark" });
		const viewer = await openTrace(page, "sepia");
		await expectDark(viewer);
	});
});
