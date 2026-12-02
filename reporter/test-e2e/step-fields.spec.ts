import { createServer, type Server } from "node:http";
import { expect } from "@playwright/test";
import { test } from "../dist/fixture.mjs";

// The steps of these tests are checked against the spans written for them by
// ./step-fields-reporter.ts, and are the corpus it records: one of each kind
// of step a test model reads.

const FORM = `<!doctype html>
<html>
	<body>
		<h1 id="items">Checkout</h1>
		<label>Email <input id="email" /></label>
		<label>Company <input id="company" /></label>
		<label for="market">Market</label>
		<select id="market">
			<option value="SE">Sweden</option>
			<option value="DK">Denmark</option>
		</select>
		<label><input type="checkbox" /> Accept terms</label>
		<ul><li>Alpha</li><li>Beta</li><li>Gamma</li></ul>
		<button>Next</button>
		<div id="out">Ready 0</div>
		<div id="hidden" hidden>Hidden</div>
		<script>
			let clicks = 0;
			document.querySelector("button").addEventListener("click", () => {
				document.querySelector("#out").textContent = "Ready " + ++clicks;
			});
		</script>
	</body>
</html>`;

let server: Server;
let baseUrl: string;

test.beforeAll(async () => {
	server = createServer((request, response) => {
		if (request.url?.startsWith("/api/")) {
			response.writeHead(request.method === "POST" ? 201 : 200, {
				"content-type": "application/json",
			});
			response.end(JSON.stringify({ ok: true, id: "jtvj5d" }));
			return;
		}
		response.writeHead(200, { "content-type": "text/html" });
		response.end(FORM);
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
});

test.beforeEach(async ({ page }) => {
	await page.goto(`${baseUrl}/form`);
});

test("navigation", async ({ page }) => {
	await page.goto(`${baseUrl}/orders/8f3a?session=3l5eml&tab#items`);
	await expect(page).toHaveURL(/session=3l5eml/);
	await page.waitForLoadState("networkidle");
	await page.goto(`${baseUrl}/form?redirect=${encodeURIComponent(baseUrl)}`);
	await page.waitForURL(/redirect=/);
	await expect(page).toHaveTitle("");
});

test("form inputs", async ({ page }) => {
	await page.getByLabel("Email").fill("ana-8f3a@test.dev");
	await page.getByLabel("Email").press("Tab");
	await page.keyboard.press("Escape");
	await page.getByLabel("Market").selectOption("DK");
	await page.getByLabel("Market").selectOption({ label: "Sweden" });
	await page.getByLabel("Accept terms").check();
	await page.locator("#out").click({ position: { x: 2, y: 2 } });
	await page.getByText("Beta", { exact: true }).click({ button: "right" });
	await page.getByRole("listitem").filter({ hasText: /Gam/ }).click();
	await page.getByRole("listitem").nth(1).hover();
	await page.getByRole("button", { name: "Next", exact: true }).dblclick();
	await page.mouse.click(10, 10);
});

test("assertions", async ({ page }) => {
	await expect(page.locator("#out")).toHaveText(/Ready \d/);
	await expect(page.locator("#out")).toContainText("Ready");
	await expect(page.locator("li")).toHaveText(["Alpha", "Beta", "Gamma"]);
	await expect(page.locator("#hidden")).not.toBeVisible();
	await page.getByLabel("Company").fill("Acme");
	await expect(page.getByLabel("Company")).toHaveAttribute("id", "company");
	await expect(page.getByRole("heading"), "the heading is shown").toBeVisible();
	expect({ ok: true, id: "jtvj5d" }).toEqual({ ok: true, id: "jtvj5d" });
	expect(typeof "jtvj5d", "id jtvj5d should be a string").toBe("string");
	expect.soft(3).toBe(3);
	expect(await page.locator("li").count()).toBe(3);
});

test("poll and toPass", async ({ page }) => {
	let polls = 0;
	await expect.poll(() => ++polls, { intervals: [10] }).toBe(3);
	await expect
		.poll(() => page.locator("#out").textContent(), { intervals: [10] })
		.toBe("Ready 0");

	let attempts = 0;
	await expect(async () => {
		attempts++;
		await page.getByRole("button", { name: "Next" }).click();
		expect(attempts).toBeGreaterThan(2);
	}).toPass({ intervals: [10] });
});

test("test steps", async ({ page }) => {
	await test.step("Create order jyc5oj", async () => {
		await test.step("Fill in the form", async () => {
			await page.getByLabel("Email").fill("ana@test.dev");
			await test.step("Choose a market", async () => {
				await page.getByLabel("Market").selectOption("SE");
			});
		});
		await page.getByRole("button", { name: "Next" }).click();
	});

	// Params and a subtitle are reported from Playwright 1.63.
	await test.step(
		"Pay for order",
		async () => {
			await expect(page.locator("#out")).toHaveText("Ready 1");
		},
		{
			params: {
				orderId: "jyc5oj",
				market: "SE",
				count: 2,
				express: false,
				missing: null,
				address: { street: "Main", city: "Malmö" },
				lines: [{ sku: "a1", quantity: 1 }],
				empty: {},
			},
			subtitle: "jyc5oj",
		},
	);
});

test("api requests", async ({ request }) => {
	const created = await request.post(`${baseUrl}/api/orders?market=SE`, {
		data: { sku: "a1" },
	});
	await expect(created).toBeOK();
	await test.step("Load the order", async () => {
		const order = await request.get(`${baseUrl}/api/orders/jtvj5d`, {
			params: { expand: "lines" },
		});
		expect(await order.json()).toEqual({ ok: true, id: "jtvj5d" });
	});
	await request.fetch(`${baseUrl}/api/orders/jtvj5d`, { method: "PUT" });
	await request.delete(`${baseUrl}/api/orders/jtvj5d`);
});

test("loop", async ({ page }) => {
	for (let round = 1; round <= 3; round++) {
		await page.getByRole("button", { name: "Next" }).click();
		await expect(page.locator("#out")).toHaveText(`Ready ${round}`);
	}

	for (let attempt = 1; attempt <= 2; attempt++) {
		await test.step(`retry attempt ${attempt}`, async () => {
			await page.getByLabel("Email").fill(`attempt-${attempt}@test.dev`);
		});
	}
});
