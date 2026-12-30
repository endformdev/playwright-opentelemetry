import {
	type Browser,
	type BrowserContextOptions,
	expect,
} from "@playwright/test";
import { test } from "../dist/fixture.mjs";

// ./storage-state-reporter.ts verifies the OTLP trace ZIPs written for these
// tests, including exact sanitized attributes, step call sites, and zero
// leakage of cookie names/values/domains or localStorage keys/values.

function createContextWithoutAwait(
	browser: Browser,
	storageState: BrowserContextOptions["storageState"],
) {
	return browser.newContext({ storageState });
}

async function createContextInAsyncHelper(
	browser: Browser,
	storageState: BrowserContextOptions["storageState"],
) {
	return await browser.newContext({ storageState });
}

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

test.describe("test.use contextOptions", () => {
	test.use({
		contextOptions: {
			storageState: "./test-e2e/fixtures/override-auth.json",
		},
	});

	test("test.use contextOptions storageState", async ({ page }) => {
		await page.setContent("<h1>ContextOptions Auth</h1>");
		await expect(page.getByRole("heading")).toHaveText("ContextOptions Auth");
	});
});

test.describe("test.use inline object", () => {
	test.use({
		storageState: {
			cookies: [
				{
					name: "inline_session",
					value: "inline-cookie-sentinel",
					domain: "inline-cookie-domain.internal.test",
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
					domain: "custom-cookie-domain.internal.test",
					path: "/",
					expires: -1,
					httpOnly: true,
					secure: false,
					sameSite: "Lax",
				},
				{
					name: "custom_prefs",
					value: "custom-prefs-sentinel",
					domain: "custom-cookie-domain.internal.test",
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

test("browser.newPage, helpers, continuation line, and concurrent Promise.all storageState", async ({
	browser,
}) => {
	const helperContext = await createContextWithoutAwait(
		browser,
		"./test-e2e/fixtures/override-auth.json",
	);
	const continuationContext = await browser.newContext({
		storageState: { cookies: [], origins: [] },
	});
	const [multiA, multiB] = await Promise.all([
		browser.newContext({
			storageState: "./test-e2e/fixtures/override-auth.json",
		}),
		browser.newContext({
			storageState: { cookies: [], origins: [] },
		}),
	]);
	// Concurrent calls through the same helper where one succeeds (file) and
	// one fails in RPC (invalid cookie) must never swap labels.
	const [fileResult, failedInlineResult] = await Promise.allSettled([
		createContextInAsyncHelper(
			browser,
			"./test-e2e/fixtures/override-auth.json",
		),
		createContextInAsyncHelper(browser, {
			cookies: [
				{
					name: "broken_cookie",
					value: "broken-cookie-sentinel",
					domain: "",
					path: "/",
					expires: -1,
					httpOnly: false,
					secure: false,
					sameSite: "Lax",
				},
			],
			origins: [],
		}),
	]);
	expect(fileResult.status).toBe("fulfilled");
	expect(failedInlineResult.status).toBe("rejected");

	const regularPage = await helperContext.newPage();
	const ownedPage = await browser.newPage({
		storageState: "./test-e2e/fixtures/override-auth.json",
	});

	// Ground-truth parent steps verify concurrent helper calls never swap labels
	// (each attributed step must match its parent step, or omit on a timing tie).
	const concurrentContexts = await Promise.all([
		test.step("ground-truth-file-1", () =>
			createContextInAsyncHelper(
				browser,
				"./test-e2e/fixtures/override-auth.json",
			)),
		test.step("ground-truth-empty-1", () =>
			createContextInAsyncHelper(browser, { cookies: [], origins: [] })),
		test.step("ground-truth-file-2", () =>
			createContextInAsyncHelper(
				browser,
				"./test-e2e/fixtures/override-auth.json",
			)),
		test.step("ground-truth-empty-2", () =>
			createContextInAsyncHelper(browser, { cookies: [], origins: [] })),
	]);

	try {
		await ownedPage.setContent("<h1>Owned Page</h1>");
		await expect(ownedPage.getByRole("heading")).toHaveText("Owned Page");
	} finally {
		for (const ctx of concurrentContexts) {
			await ctx.close();
		}
		await ownedPage.close();
		await regularPage.close();
		if (fileResult.status === "fulfilled") {
			await fileResult.value.close();
		}
		await multiB.close();
		await multiA.close();
		await continuationContext.close();
		await helperContext.close();
	}
});
