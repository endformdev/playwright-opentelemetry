import { createServer } from "node:http";
import {
	expect,
	PLAYWRIGHT_OTEL_RUNTIME_SYMBOL,
	type PlaywrightOtelRuntime,
	test,
	withoutFetchCapture,
	withSpan,
} from "../dist/fixture.mjs";

test("records custom spans and scopes fetch capture inside a Playwright worker", async ({
	testTraceContext,
}) => {
	const receivedTraceparents = new Map<string, string | undefined>();
	const server = createServer((request, response) => {
		const header = request.headers.traceparent;
		receivedTraceparents.set(
			request.url ?? "/",
			typeof header === "string" ? header : undefined,
		);
		response.writeHead(200, { "content-type": "application/json" });
		response.end('{"ok":true}');
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

	try {
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("Server did not bind to a TCP port");
		}
		const baseUrl = `http://127.0.0.1:${address.port}`;

		await withSpan(
			"Model thinking",
			async (span) => {
				span.setAttributes({
					"agent.name": "verify",
					"agent.turn": 1,
					"ai.model": "anthropic/claude-sonnet-4-5",
				});
				span.addEvent("agent.tool_call", { "agent.tool.name": "run" });
				await fetch(`${baseUrl}/llm`, { method: "POST" });
			},
			{ kind: "client", captureFetch: false },
		);

		await withSpan("Checkout", async () => {
			await fetch(`${baseUrl}/sut`, { method: "POST" });
		});

		await withoutFetchCapture(async () => {
			await fetch(`${baseUrl}/suppressed`);
		});

		const runtime = (
			globalThis as Record<symbol, PlaywrightOtelRuntime | undefined>
		)[PLAYWRIGHT_OTEL_RUNTIME_SYMBOL];
		expect(runtime?.version).toBe(1);
		await runtime!.withSpan(
			"Via global runtime",
			async () => {
				await fetch(`${baseUrl}/runtime-suppressed`);
			},
			{ captureFetch: false },
		);

		const modelSpan = testTraceContext.spans.find(
			(s) => s.name === "Model thinking",
		);
		expect(modelSpan).toEqual(
			expect.objectContaining({
				parentSpanId: testTraceContext.rootSpanId,
				kind: 3,
				attributes: {
					"agent.name": "verify",
					"agent.turn": 1,
					"ai.model": "anthropic/claude-sonnet-4-5",
				},
			}),
		);
		expect(modelSpan?.events).toHaveLength(1);

		const checkoutSpan = testTraceContext.spans.find(
			(s) => s.name === "Checkout",
		)!;
		const sutFetch = testTraceContext.testFetches?.find((f) =>
			f.url.endsWith("/sut"),
		)!;
		expect(sutFetch.parentSpanId).toBe(checkoutSpan.spanId);

		// Suppressed fetch calls produced no captured fetches and no traceparent headers.
		expect(
			(testTraceContext.testFetches ?? []).filter((f) =>
				["/llm", "/suppressed", "/runtime-suppressed"].some((suffix) =>
					f.url.endsWith(suffix),
				),
			),
		).toEqual([]);
		expect(receivedTraceparents.get("/llm")).toBeUndefined();
		expect(receivedTraceparents.get("/suppressed")).toBeUndefined();
		expect(receivedTraceparents.get("/runtime-suppressed")).toBeUndefined();
		expect(receivedTraceparents.get("/sut")).toMatch(
			new RegExp(`^00-${testTraceContext.traceId}-${sutFetch.spanId}-01$`),
		);
	} finally {
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
	}
});
