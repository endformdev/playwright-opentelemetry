import { createServer, type Server } from "node:http";
import { expect } from "@playwright/test";
import { test } from "../dist/fixture.mjs";

test("records the request headers that mark prefetches", async ({
	page,
	testTraceContext,
}) => {
	const server = await startFixtureServer();
	try {
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("Fixture server did not bind to a TCP port");
		}

		await page.goto(`http://127.0.0.1:${address.port}/`);
		await expect(page.locator("body")).toHaveAttribute(
			"data-router-prefetch",
			"done",
		);

		const attributesOf = (path: string) =>
			testTraceContext.spans.find(
				(span) => span.attributes["url.path"] === path,
			)?.attributes;

		await expect
			.poll(() => attributesOf("/router-prefetch"))
			.toEqual(
				expect.objectContaining({
					"http.request.header.next-router-prefetch": ["1"],
				}),
			);
		await expect
			.poll(() => attributesOf("/link-prefetch"))
			.toEqual(
				expect.objectContaining({
					"http.request.header.sec-purpose": [
						expect.stringContaining("prefetch"),
					],
				}),
			);

		const documentAttributes = attributesOf("/") ?? {};
		expect(
			Object.keys(documentAttributes).filter((name) =>
				name.startsWith("http.request.header."),
			),
		).toEqual([]);
	} finally {
		await closeServer(server);
	}
});

test.describe("without trace header propagation", () => {
	test.use({
		playwrightOpentelemetry: {
			propagateTraceHeaders: false,
			storeTraceZip: true,
		},
	});

	test("still records browser-added sec-purpose via bounded request.allHeaders()", async ({
		page,
		testTraceContext,
	}) => {
		const server = await startFixtureServer();
		try {
			const address = server.address();
			if (!address || typeof address === "string") {
				throw new Error("Fixture server did not bind to a TCP port");
			}

			await page.goto(`http://127.0.0.1:${address.port}/`);
			await expect(page.locator("body")).toHaveAttribute(
				"data-router-prefetch",
				"done",
			);

			const attributesOf = (path: string) =>
				testTraceContext.spans.find(
					(span) => span.attributes["url.path"] === path,
				)?.attributes;

			await expect
				.poll(() => attributesOf("/link-prefetch"))
				.toEqual(
					expect.objectContaining({
						"http.request.header.sec-purpose": [
							expect.stringContaining("prefetch"),
						],
					}),
				);
			await expect
				.poll(() => attributesOf("/router-prefetch"))
				.toEqual(
					expect.objectContaining({
						"http.request.header.next-router-prefetch": ["1"],
					}),
				);
		} finally {
			await closeServer(server);
		}
	});
});

function startFixtureServer(): Promise<Server> {
	const server = createServer((request, response) => {
		if (request.url === "/") {
			response.writeHead(200, { "content-type": "text/html" });
			response.end(`<head><link rel="prefetch" href="/link-prefetch"></head>
<body><script>
fetch("/router-prefetch", { headers: { "next-router-prefetch": "1" } })
	.then(() => { document.body.dataset.routerPrefetch = "done"; });
</script></body>`);
			return;
		}

		if (
			request.url === "/link-prefetch" ||
			request.url === "/router-prefetch"
		) {
			response.writeHead(200, { "content-type": "text/plain" });
			response.end("prefetched");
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
