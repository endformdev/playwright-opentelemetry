import { type BrowserContext, expect } from "@playwright/test";
import { test } from "../dist/fixture.mjs";

// Runs in the `chromium-authenticated` project with project-level
// `use.storageState: "./test-e2e/fixtures/project-auth.json"`.
// Verified by ./storage-state-reporter.ts.

test("inherits project-level storageState", async ({ page }) => {
	await page.setContent("<h1>Project Auth</h1>");
	await expect(page.getByRole("heading")).toHaveText("Project Auth");
});

test.describe("override with empty reset", () => {
	test.use({ storageState: { cookies: [], origins: [] } });

	test("opts out of project storageState with empty reset", async ({
		page,
	}) => {
		await page.setContent("<h1>Opted Out</h1>");
		await expect(page.getByRole("heading")).toHaveText("Opted Out");
	});
});

test.describe("override with file path", () => {
	test.use({ storageState: "./test-e2e/fixtures/override-auth.json" });

	test("overrides project storageState with file path", async ({ page }) => {
		await page.setContent("<h1>Overridden</h1>");
		await expect(page.getByRole("heading")).toHaveText("Overridden");
	});
});

test("browser.newContext inside project-authenticated test", async ({
	browser,
}) => {
	const inheritedContext = await browser.newContext();
	const overriddenContext = await browser.newContext({
		storageState: "./test-e2e/fixtures/override-auth.json",
	});
	const emptyContext = await browser.newContext({
		storageState: { cookies: [], origins: [] },
	});
	const unsetContext = await browser.newContext({
		storageState: undefined,
	});

	try {
		const page = await inheritedContext.newPage();
		await page.setContent("<h1>Project Custom Contexts</h1>");
		await expect(page.getByRole("heading")).toHaveText(
			"Project Custom Contexts",
		);
	} finally {
		await unsetContext.close();
		await emptyContext.close();
		await overriddenContext.close();
		await inheritedContext.close();
	}
});

test.describe("beforeAll context inherits project storageState", () => {
	let sharedContext: BrowserContext;

	test.beforeAll(async ({ browser }) => {
		sharedContext = await browser.newContext();
	});

	test.afterAll(async () => {
		await sharedContext.close();
	});

	test("attributes beforeAll browser.newContext to project storageState", async () => {
		const page = await sharedContext.newPage();
		try {
			await page.setContent("<h1>BeforeAll Context</h1>");
			await expect(page.getByRole("heading")).toHaveText("BeforeAll Context");
		} finally {
			await page.close();
		}
	});
});
