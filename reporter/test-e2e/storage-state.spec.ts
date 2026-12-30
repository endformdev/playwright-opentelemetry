import { expect } from "@playwright/test";
import { test } from "../dist/fixture.mjs";

// ./storage-state-reporter.ts verifies the OTLP trace ZIPs written for these
// tests, including exact sanitized attributes, step call sites, and zero
// leakage of cookie/localStorage names or values.

test("anonymous test has no storageState attributes", async ({ page }) => {
	await page.setContent("<h1>Anonymous</h1>");
	await expect(page.getByRole("heading")).toHaveText("Anonymous");
});

test.describe("test.use file path", () => {
	test.use({ storageState: "./test-e2e/fixtures/override-auth.json" });

	test("test.use file path storageState", async ({ page }) => {
		await page.setContent("<h1>File Auth</h1>");
		await expect(page.getByRole("heading")).toHaveText("File Auth");
	});
});

test.describe("test.use inline object", () => {
	test.use({
		storageState: {
			cookies: [
				{
					name: "inline_session",
					value: "inline-cookie-sentinel",
					domain: "inline.example.test",
					path: "/",
					expires: -1,
					httpOnly: true,
					secure: false,
					sameSite: "Lax",
				},
			],
			origins: [
				{
					origin: "http://inline.example.test",
					localStorage: [{ name: "inline_token", value: "inline-ls-sentinel" }],
				},
			],
		},
	});

	test("test.use inline storageState", async ({ page }) => {
		await page.setContent("<h1>Inline Auth</h1>");
		await expect(page.getByRole("heading")).toHaveText("Inline Auth");
	});
});

test("custom browser.newContext storageState variants", async ({ browser }) => {
	const fileContext = await browser.newContext({
		storageState: "./test-e2e/fixtures/override-auth.json",
	});
	const inlineContext = await browser.newContext({
		storageState: {
			cookies: [
				{
					name: "custom_session",
					value: "custom-cookie-sentinel",
					domain: "custom.example.test",
					path: "/",
					expires: -1,
					httpOnly: true,
					secure: false,
					sameSite: "Lax",
				},
				{
					name: "custom_prefs",
					value: "custom-prefs-sentinel",
					domain: "custom.example.test",
					path: "/",
					expires: -1,
					httpOnly: false,
					secure: false,
					sameSite: "Lax",
				},
			],
			origins: [
				{
					origin: "http://custom.example.test",
					localStorage: [{ name: "custom_token", value: "custom-ls-sentinel" }],
				},
			],
		},
	});
	const emptyContext = await browser.newContext({
		storageState: { cookies: [], origins: [] },
	});
	const plainContext = await browser.newContext();

	try {
		const page = await fileContext.newPage();
		await page.setContent("<h1>Custom Contexts</h1>");
		await expect(page.getByRole("heading")).toHaveText("Custom Contexts");
	} finally {
		await plainContext.close();
		await emptyContext.close();
		await inlineContext.close();
		await fileContext.close();
	}
});
