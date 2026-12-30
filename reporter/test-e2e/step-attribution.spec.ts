import { createServer, type Server } from "node:http";
import { type Browser, expect, type Page } from "@playwright/test";
import { test } from "../dist/fixture.mjs";

// ./step-attribution-reporter.ts verifies the OTLP trace ZIPs produced for
// each test in this file (both `playwright-tests` step spans and
// `playwright-browser` page/route/HTTP spans), as well as Playwright's own
// step locations for wrapped `browser.newContext()` calls.

let server: Server;
let baseUrl: string;

test.beforeAll(async () => {
	server = createServer((request, response) => {
		const urlPath = request.url ?? "/";

		if (urlPath === "/single-main") {
			response.writeHead(200, { "content-type": "text/html" });
			response.end(`<!doctype html><body>
				<h1 id="heading">Main tab</h1>
				<button id="open-popup" onclick="window.open('/single-popup')">Open popup</button>
			</body>`);
			return;
		}

		if (urlPath === "/single-tab-2") {
			response.writeHead(200, { "content-type": "text/html" });
			response.end(`<!doctype html><body>
				<h1 id="heading">Second tab</h1>
				<button id="push-route" onclick="history.pushState({}, '', '/single-tab-2/details'); document.getElementById('heading').textContent = 'Second tab details'; fetch('/api/tab-2');">Details</button>
			</body>`);
			return;
		}

		if (urlPath === "/single-popup") {
			response.writeHead(200, { "content-type": "text/html" });
			response.end(`<!doctype html><body>
				<h1 id="popup-heading">Popup window</h1>
				<script>fetch('/api/popup');</script>
			</body>`);
			return;
		}

		if (urlPath === "/owner" || urlPath === "/member") {
			const actor = urlPath.slice(1);
			response.writeHead(200, { "content-type": "text/html" });
			response.end(`<!doctype html><body>
				<h1 id="actor">${actor}</h1>
				<button id="act" onclick="fetch('/api/${actor}').then(() => { document.getElementById('status').textContent = '${actor}-done'; })">Act</button>
				<div id="status">idle</div>
			</body>`);
			return;
		}

		if (urlPath.startsWith("/api/")) {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ ok: true, path: urlPath }));
			return;
		}

		response.writeHead(404, { "content-type": "text/plain" });
		response.end("not found");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("The server did not bind to a TCP port");
	}
	baseUrl = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
	await new Promise((resolve) => server.close(resolve));
	server.closeAllConnections();
});

async function runActorAction(page: Page, expectedStatus: string, delayMs = 0) {
	if (delayMs > 0) {
		await new Promise((resolve) => setTimeout(resolve, delayMs));
	}
	await page.locator("#act").click();
	await expect(page.locator("#status")).toHaveText(expectedStatus);
}

const makeContextArrow = (browser: Browser) => browser.newContext();

async function makeContextAsync(browser: Browser) {
	return browser.newContext();
}

test("single context multi-tab and popup attribution", async ({
	page,
	context,
}) => {
	await page.goto(`${baseUrl}/single-main`);
	await expect(page.locator("#heading")).toHaveText("Main tab");

	const tab2 = await context.newPage();
	await tab2.goto(`${baseUrl}/single-tab-2`);
	const tab2ApiResponse = tab2.waitForResponse("**/api/tab-2");
	await tab2.locator("#push-route").click();
	await tab2ApiResponse;
	await expect(tab2.locator("#heading")).toHaveText("Second tab details");

	const popupPromise = page.waitForEvent("popup");
	await page.locator("#open-popup").click();
	const popup = await popupPromise;
	await expect(popup.locator("#popup-heading")).toHaveText("Popup window");
	await popup.close();
	await tab2.close();
});

test("multi-context two actors attribution", async ({ browser }) => {
	const ownerContext = await browser.newContext();
	const memberContext = await browser.newContext();
	try {
		const ownerPage = await ownerContext.newPage();
		const memberPage = await memberContext.newPage();

		await ownerPage.goto(`${baseUrl}/owner`);
		await memberPage.goto(`${baseUrl}/member`);

		await runActorAction(ownerPage, "owner-done");
		await runActorAction(memberPage, "member-done");

		await expect(ownerPage.locator("#actor")).toBeVisible();
		await expect(memberPage.locator("#actor")).toBeVisible();
		await ownerContext.request.get(`${baseUrl}/api/owner-req`);
		await memberPage.request.get(`${baseUrl}/api/member-req`);
		expect(1).toBe(1);
	} finally {
		await memberContext.close();
		await ownerContext.close();
	}
});

test("concurrent actors through a shared helper keep their own context and page", async ({
	browser,
}) => {
	const ownerContext = await browser.newContext();
	const memberContext = await browser.newContext();
	try {
		const ownerPage = await ownerContext.newPage();
		const memberPage = await memberContext.newPage();

		await ownerPage.goto(`${baseUrl}/owner`);
		await memberPage.goto(`${baseUrl}/member`);

		// Owner starts later than Member so server call order (Member, Owner)
		// differs from step tree order (Owner, Member).
		await Promise.all([
			test.step("Owner acts", () =>
				runActorAction(ownerPage, "owner-done", 200)),
			test.step("Member acts", () =>
				runActorAction(memberPage, "member-done", 0)),
		]);
	} finally {
		await memberContext.close();
		await ownerContext.close();
	}
});

test("browser.newPage and helper/multi-line/deferred browser.newContext patterns", async ({
	browser,
}) => {
	const ctxFromArrow = await makeContextArrow(browser);
	const ctxFromAsync = await makeContextAsync(browser);
	const [ctxParallelA, ctxParallelB] = await Promise.all([
		browser.newContext(),
		browser.newContext(),
	]);
	const deferredPromise = browser.newContext();
	const ctxDeferred = await deferredPromise;
	const directPage = await browser.newPage();

	try {
		await directPage.goto(`${baseUrl}/owner`);
		await expect(directPage.locator("#actor")).toBeVisible();
	} finally {
		await directPage.context().close();
		await ctxDeferred.close();
		await ctxParallelB.close();
		await ctxParallelA.close();
		await ctxFromAsync.close();
		await ctxFromArrow.close();
	}
});

test.describe("attachFixtureData and screenshots-off attribution", () => {
	test.use({
		playwrightOpentelemetry: {
			storeTraceZip: true,
			attachFixtureData: true,
			screenshots: false,
		},
	});

	test("attributes spans and steps via attached fixture data without screenshots", async ({
		browser,
	}) => {
		const ownerContext = await browser.newContext();
		const memberContext = await browser.newContext();
		try {
			const ownerPage = await ownerContext.newPage();
			const memberPage = await memberContext.newPage();

			await ownerPage.goto(`${baseUrl}/owner`);
			await memberPage.goto(`${baseUrl}/member`);
			await runActorAction(ownerPage, "owner-done");
			await runActorAction(memberPage, "member-done");
			await ownerContext.request.get(`${baseUrl}/api/owner-req`);
			await memberPage.request.get(`${baseUrl}/api/member-req`);
			expect(1).toBe(1);
		} finally {
			await memberContext.close();
			await ownerContext.close();
		}
	});
});
