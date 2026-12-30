import { createServer, type Server } from "node:http";
import {
	expect,
	test as base,
	withoutFetchCapture,
	withSpan,
} from "../dist/fixture.mjs";

export const TEST_WORKER_FETCH_TRACE_TEST_NAME =
	"test worker fetch fixture trace";
export const TEST_WORKER_FETCH_LIFECYCLE_TEST_NAME =
	"attributes fetch call-site, phase, and enclosing step across lifecycle";

const test = base.extend<{ fetchedInFixture: string }>({
	fetchedInFixture: [
		async ({ testTraceContext }, use) => {
			const server = await startFixtureServer();
			try {
				const address = server.address();
				if (!address || typeof address === "string") {
					throw new Error("Fixture server did not bind to a TCP port");
				}

				const response = await fetch(
					`http://127.0.0.1:${address.port}/fixture-fetch?source=test-worker`,
				);
				// The fetch carries the test's trace to the service it calls.
				expect(response.headers.get("x-received-traceparent")).toMatch(
					new RegExp(`^00-${testTraceContext.traceId}-[0-9a-f]{16}-01$`),
				);
				await use(await response.text());
			} finally {
				await closeServer(server);
			}
		},
		{ auto: true },
	],
});

test(TEST_WORKER_FETCH_TRACE_TEST_NAME, async ({ fetchedInFixture }) => {
	expect(fetchedInFixture).toBe("fixture fetch response");
});

interface LifecycleServer {
	baseUrl: string;
	receivedTraceparents: Map<string, string | undefined>;
}

const lifecycleTest = base.extend<{
	lifecycleServer: LifecycleServer;
	lifecycleFixture: string;
}>({
	lifecycleServer: async (
		// oxlint-disable-next-line no-empty-pattern -- Playwright requires an object pattern for fixture dependencies
		{},
		use,
		testInfo,
	) => {
		const receivedTraceparents = new Map<string, string | undefined>();
		const server = createServer((request, response) => {
			const urlPath = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
			const header = request.headers.traceparent;
			receivedTraceparents.set(
				urlPath,
				typeof header === "string" ? header : undefined,
			);
			// Ensure every captured fetch has positive millisecond duration so
			// timestamp-based step attribution is deterministic across fast runs.
			setTimeout(() => {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ path: urlPath }));
			}, 5);
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", reject);
				resolve();
			});
		});

		const address = server.address();
		if (!address || typeof address === "string") {
			await closeServer(server);
			throw new Error("Lifecycle server did not bind to a TCP port");
		}
		const baseUrl = `http://127.0.0.1:${address.port}`;
		try {
			await use({ baseUrl, receivedTraceparents });
		} finally {
			testInfo.annotations.push({
				type: "testFetchReceivedTraceparents",
				description: JSON.stringify(Object.fromEntries(receivedTraceparents)),
			});
			await closeServer(server);
		}
	},
	lifecycleFixture: async ({ lifecycleServer }, use) => {
		const setupResponse = await fetch(
			`${lifecycleServer.baseUrl}/setup-fixture`,
		);
		expect(setupResponse.status).toBe(200);
		await use("seeded");
		const teardownResponse = await fetch(
			`${lifecycleServer.baseUrl}/teardown-fixture`,
			{ method: "DELETE" },
		);
		expect(teardownResponse.status).toBe(200);
	},
});

lifecycleTest.describe("fetch phase and step attribution", () => {
	lifecycleTest.beforeEach(async ({ lifecycleServer }) => {
		const res = await fetch(`${lifecycleServer.baseUrl}/before-each`);
		expect(res.status).toBe(200);
		await withSpan("Custom before span", async () => {
			const customRes = await fetch(
				`${lifecycleServer.baseUrl}/with-span-before`,
			);
			expect(customRes.status).toBe(200);
		});
	});

	lifecycleTest.afterEach(async ({ lifecycleServer }) => {
		const res = await fetch(`${lifecycleServer.baseUrl}/after-each`, {
			method: "POST",
		});
		expect(res.status).toBe(200);
	});

	lifecycleTest(
		TEST_WORKER_FETCH_LIFECYCLE_TEST_NAME,
		async ({ lifecycleFixture, lifecycleServer, testTraceContext }) => {
			expect(lifecycleFixture).toBe("seeded");

			const bodyRes = await fetch(`${lifecycleServer.baseUrl}/body`);
			expect(bodyRes.status).toBe(200);

			await lifecycleTest.step("Body step", async () => {
				const stepRes = await fetch(`${lifecycleServer.baseUrl}/body-step`, {
					method: "POST",
				});
				expect(stepRes.status).toBe(200);
			});

			await withSpan("Custom body span", async () => {
				const customRes = await fetch(`${lifecycleServer.baseUrl}/with-span`);
				expect(customRes.status).toBe(200);
			});

			await withoutFetchCapture(async () => {
				const suppressedRes = await fetch(
					`${lifecycleServer.baseUrl}/suppressed`,
				);
				expect(suppressedRes.status).toBe(200);
			});

			expect(
				lifecycleServer.receivedTraceparents.get("/suppressed"),
			).toBeUndefined();
			for (const path of [
				"/setup-fixture",
				"/before-each",
				"/with-span-before",
				"/body",
				"/body-step",
				"/with-span",
			]) {
				expect(lifecycleServer.receivedTraceparents.get(path)).toMatch(
					new RegExp(`^00-${testTraceContext.traceId}-[0-9a-f]{16}-01$`),
				);
			}
		},
	);
});

function startFixtureServer(): Promise<Server> {
	const server = createServer((request, response) => {
		if (request.url?.startsWith("/fixture-fetch")) {
			setTimeout(() => {
				response.writeHead(202, {
					"content-type": "text/plain",
					"x-received-traceparent": request.headers.traceparent ?? "none",
				});
				response.end("fixture fetch response");
			}, 5);
			return;
		}

		response.writeHead(404, { "content-type": "text/plain" });
		response.end("not found");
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
