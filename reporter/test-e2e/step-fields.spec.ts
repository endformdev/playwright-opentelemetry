import { createServer, type Server } from "node:http";
import { expect } from "@playwright/test";
import { test } from "../dist/fixture.mjs";

// ./step-fields-reporter.ts checks the steps of these tests against the spans
// written for them. ../test-unit/reporter-step-fields.test.ts covers each
// kind of step; these check what only a real run shows: which steps the
// reporter leaves out, the order of steps that start in the same millisecond,
// and where request steps are located.

const FORM = `<!doctype html>
<html>
	<body>
		<label>Email <input /></label>
		<label for="market">Market</label>
		<select id="market"><option>SE</option><option>DK</option></select>
		<button>Next</button>
		<div id="out">Ready 0</div>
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
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ ok: true }));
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

test("page steps", async ({ page }) => {
	await page.goto(`${baseUrl}/form?session=3l5eml#items`);
	await page.getByLabel("Email").fill("ana@test.dev");
	await page.getByLabel("Market").selectOption("DK");
	await page.locator("#out").click({ position: { x: 2, y: 2 } });
	await expect(page.locator("#out")).toHaveText(/Ready \d/);
	expect(1, "one is one").toBe(1);
	expect(2).toBe(2);

	let polls = 0;
	await expect.poll(() => ++polls, { intervals: [10] }).toBe(2);
	for (let round = 1; round <= 2; round++) {
		await page.getByRole("button", { name: "Next" }).click();
	}
	await expect(async () => {
		await expect(page.locator("#out")).toHaveText("Ready 2");
	}).toPass({ intervals: [10] });
});

test("test steps and requests", async ({ request }) => {
	await test.step(
		"Create order",
		async () => {
			await test.step("Post the order", async () => {
				await request.post(`${baseUrl}/api/orders?market=SE`, {
					data: { sku: "a1" },
				});
			});
			await request.get(`${baseUrl}/api/orders/jtvj5d`);
		},
		{ params: { orderId: "jtvj5d", missing: null, empty: {} } },
	);
});
