import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ActiveSpan,
	PLAYWRIGHT_OTEL_RUNTIME_SYMBOL,
	type PlaywrightOtelRuntime,
	registerPlaywrightOtelRuntime,
	withoutFetchCapture,
	withSpan,
} from "../src/fixture/custom-spans";
import {
	resetTestFetchCaptureForTest,
	runWithTestFetchCapture,
} from "../src/fixture/test-fetch-capture";
import type { TestTraceContext } from "../src/fixture/trace-context";
import { generateSpanId, generateTraceId } from "../src/shared/otel";

const nativeFetch = globalThis.fetch;

describe("custom spans and fetch capture scoping", () => {
	afterEach(() => {
		resetTestFetchCaptureForTest();
		globalThis.fetch = nativeFetch;
		vi.restoreAllMocks();
	});

	it("records a custom span under the test root with attributes, events, kind, and status", async () => {
		const traceContext = createTraceContext();

		const result = await runWithTestFetchCapture(traceContext, () =>
			withSpan(
				"Model thinking",
				async (span) => {
					span.updateName("Model turn 1");
					span.setAttribute("agent.turn", 1);
					span.setAttributes({
						"ai.model": "anthropic/claude-sonnet-4-5",
						"ai.tokens.input": 120,
						"ai.tokens.output": 45,
						skipped: undefined,
						nanValue: Number.NaN,
						infValue: Number.POSITIVE_INFINITY,
						nonStringArray: [1, 2] as unknown as string[],
					});
					span.addEvent("agent.tool_call", {
						"agent.tool.name": "run",
						"agent.tool.summary": "await page.click('button')",
					});
					span.setStatus({ code: "ok" });
					// OTel spec: status cannot be downgraded once set to ok.
					span.setStatus({ code: "error", message: "ignored" });
					span.setStatus({ code: "unset" });
					return "done";
				},
				{
					kind: "client",
					attributes: {
						"agent.name": "intent:generate",
						tags: ["a", "b"],
					},
				},
			),
		);

		expect(result).toBe("done");
		expect(traceContext.spans).toHaveLength(1);
		const [span] = traceContext.spans;
		expect(span).toEqual(
			expect.objectContaining({
				traceId: traceContext.traceId,
				parentSpanId: traceContext.rootSpanId,
				name: "Model turn 1",
				kind: 3,
				status: { code: 1 },
				attributes: {
					"agent.name": "intent:generate",
					tags: ["a", "b"],
					"agent.turn": 1,
					"ai.model": "anthropic/claude-sonnet-4-5",
					"ai.tokens.input": 120,
					"ai.tokens.output": 45,
				},
			}),
		);
		expect(span.startTime).toBeInstanceOf(Date);
		expect(span.endTime).toBeInstanceOf(Date);
		expect(span.endTime.getTime()).toBeGreaterThanOrEqual(
			span.startTime.getTime(),
		);
		expect(span.events).toEqual([
			expect.objectContaining({
				name: "agent.tool_call",
				attributes: {
					"agent.tool.name": "run",
					"agent.tool.summary": "await page.click('button')",
				},
			}),
		]);
	});

	it("falls back to internal kind for unknown runtime kind values", async () => {
		const traceContext = createTraceContext();

		await runWithTestFetchCapture(traceContext, async () => {
			await withSpan("unknown-kind", () => {}, {
				kind: "bogus" as unknown as "internal",
			});
		});

		expect(traceContext.spans[0]?.kind).toBe(1);
	});

	it("ignores mutations after the span has ended and copies array attributes", async () => {
		const traceContext = createTraceContext();
		const tags = ["first"];
		let leakedSpan: ActiveSpan | undefined;

		await runWithTestFetchCapture(traceContext, () =>
			withSpan("short-lived", (span) => {
				leakedSpan = span;
				span.setAttribute("tags", tags);
				tags.push("mutated");
			}),
		);

		leakedSpan?.updateName("too-late");
		leakedSpan?.setAttribute("after", true);
		leakedSpan?.setAttributes({ more: "no" });
		leakedSpan?.addEvent("late.event");
		leakedSpan?.recordException(new Error("late"));
		leakedSpan?.setStatus({ code: "error", message: "late" });

		const [span] = traceContext.spans;
		expect(span.name).toBe("short-lived");
		expect(span.attributes).toEqual({ tags: ["first"] });
		expect(span.events).toEqual([]);
		expect(span.status).toEqual({ code: 0 });
	});

	it("records uncaught exceptions with error status and rethrows without duplicating explicit recordException", async () => {
		const traceContext = createTraceContext();
		const boom = new Error("model rate limited");

		await expect(
			runWithTestFetchCapture(traceContext, () =>
				withSpan("Model thinking", () => {
					throw boom;
				}),
			),
		).rejects.toThrow(boom);

		expect(traceContext.spans[0]).toEqual(
			expect.objectContaining({
				name: "Model thinking",
				status: { code: 2, message: "model rate limited" },
				events: [
					expect.objectContaining({
						name: "exception",
						attributes: expect.objectContaining({
							"exception.type": "Error",
							"exception.message": "model rate limited",
							"exception.stacktrace": expect.any(String),
						}),
					}),
				],
			}),
		);

		// Calling recordException + custom error status before rethrowing should not duplicate events or clobber custom message.
		const traceContext2 = createTraceContext();
		await expect(
			runWithTestFetchCapture(traceContext2, () =>
				withSpan("Manual error", (span) => {
					span.recordException(boom);
					span.setStatus({ code: "error", message: "custom error" });
					throw boom;
				}),
			),
		).rejects.toThrow(boom);

		expect(traceContext2.spans[0].status).toEqual({
			code: 2,
			message: "custom error",
		});
		expect(traceContext2.spans[0].events).toHaveLength(1);
	});

	it("finalizes still-open spans when a test ends or times out mid-span", async () => {
		const traceContext = createTraceContext();
		let finishHanging!: () => void;
		const hanging = new Promise<void>((resolve) => {
			finishHanging = resolve;
		});

		await runWithTestFetchCapture(traceContext, async () => {
			void withSpan("Pending LLM call", async (span) => {
				span.setAttribute("ai.model", "claude-sonnet-4-5");
				await hanging;
				span.setAttribute("late", true);
			});
		});

		// Span is already flushed with error status when runWithTestFetchCapture exits.
		expect(traceContext.spans).toHaveLength(1);
		expect(traceContext.spans[0]).toEqual(
			expect.objectContaining({
				name: "Pending LLM call",
				status: { code: 2, message: "Span still open when test ended" },
				attributes: { "ai.model": "claude-sonnet-4-5" },
			}),
		);

		// Resolving the orphaned promise later does not emit a duplicate span or mutate it.
		finishHanging();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(traceContext.spans).toHaveLength(1);
		expect(traceContext.spans[0].attributes).toEqual({
			"ai.model": "claude-sonnet-4-5",
		});
	});

	it("nests child spans and isolates concurrent AsyncLocalStorage branches", async () => {
		const traceContext = createTraceContext();

		await runWithTestFetchCapture(traceContext, () =>
			Promise.all([
				withSpan("branch-a", async () => {
					await new Promise((resolve) => setTimeout(resolve, 10));
					await withSpan("child-a", async () => {});
				}),
				withSpan("branch-b", async () => {
					await new Promise((resolve) => setTimeout(resolve, 5));
					await withSpan("child-b", async () => {});
				}),
			]),
		);

		const byName = new Map(traceContext.spans.map((span) => [span.name, span]));
		const branchA = byName.get("branch-a")!;
		const branchB = byName.get("branch-b")!;
		const childA = byName.get("child-a")!;
		const childB = byName.get("child-b")!;

		expect(branchA.parentSpanId).toBe(traceContext.rootSpanId);
		expect(branchB.parentSpanId).toBe(traceContext.rootSpanId);
		expect(childA.parentSpanId).toBe(branchA.spanId);
		expect(childB.parentSpanId).toBe(branchB.spanId);
	});

	it("does not parent spans or fetches under a span ID leaked from a previous test trace", async () => {
		globalThis.fetch = vi
			.fn<typeof fetch>()
			.mockImplementation(async () => new Response("ok", { status: 200 }));
		const firstTrace = createTraceContext();
		const secondTrace = createTraceContext();
		let triggerLeakedWork!: () => void;
		let leakedDone!: Promise<void>;

		await runWithTestFetchCapture(firstTrace, async () => {
			void withSpan("First test span", async () => {
				leakedDone = new Promise<void>((resolve) => {
					triggerLeakedWork = () => {
						void (async () => {
							await withSpan("Span from leaked context", async () => {});
							await fetch("https://api.example.com/leaked");
							resolve();
						})();
					};
				});
				await leakedDone;
			});
		});

		await runWithTestFetchCapture(secondTrace, async () => {
			triggerLeakedWork();
			await leakedDone;
		});

		const leakedSpan = secondTrace.spans.find(
			(s) => s.name === "Span from leaked context",
		)!;
		const leakedFetch = secondTrace.spans.find((s) => s.name === "HTTP GET")!;
		expect(leakedSpan.parentSpanId).toBe(secondTrace.rootSpanId);
		expect(leakedFetch.parentSpanId).toBe(secondTrace.rootSpanId);
	});

	it("parents captured fetch calls under the enclosing custom span", async () => {
		globalThis.fetch = vi
			.fn<typeof fetch>()
			.mockImplementation(async () => new Response("ok", { status: 200 }));
		const traceContext = createTraceContext();

		await runWithTestFetchCapture(traceContext, async () => {
			await withSpan("Checkout", async () => {
				await fetch("https://api.example.com/cart", { method: "POST" });
			});
			await fetch("https://api.example.com/outside");
		});

		const checkout = traceContext.spans.find((s) => s.name === "Checkout")!;
		const cartFetch = traceContext.spans.find((s) => s.name === "HTTP POST")!;
		const outsideFetch = traceContext.spans.find((s) => s.name === "HTTP GET")!;

		expect(cartFetch.parentSpanId).toBe(checkout.spanId);
		expect(outsideFetch.parentSpanId).toBe(traceContext.rootSpanId);
	});

	it("suppresses fetch capture and traceparent headers inside captureFetch: false and withoutFetchCapture", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockImplementation(async () => new Response("ok", { status: 200 }));
		globalThis.fetch = fetchMock;
		const traceContext = createTraceContext();

		await runWithTestFetchCapture(
			traceContext,
			async () => {
				await withSpan(
					"Model thinking",
					async () => {
						await fetch("https://ai-gateway.example/v4", { method: "POST" });
						// Nested span inherits captureFetch: false
						await withSpan("Nested call", async () => {
							await fetch("https://ai-gateway.example/nested");
						});
						// Explicit opt-in re-enables capture
						await withSpan(
							"Re-enabled",
							async () => {
								await fetch("https://app.example/health");
							},
							{ captureFetch: true },
						);
					},
					{ kind: "client", captureFetch: false },
				);

				await withoutFetchCapture(async () => {
					await fetch("https://telemetry.example/ping");
				});

				// Still captured outside both scopes
				await fetch("https://app.example/api/bookings");
			},
			{ propagateTraceHeaders: true },
		);

		const httpSpans = traceContext.spans.filter((s) =>
			s.name.startsWith("HTTP "),
		);
		expect(httpSpans.map((s) => s.attributes["url.full"])).toEqual([
			"https://app.example/health",
			"https://app.example/api/bookings",
		]);

		const reEnabled = traceContext.spans.find((s) => s.name === "Re-enabled")!;
		expect(httpSpans[0].parentSpanId).toBe(reEnabled.spanId);
		expect(httpSpans[1].parentSpanId).toBe(traceContext.rootSpanId);

		// Suppressed calls did not receive traceparent headers
		const callsByUrl = new Map(
			fetchMock.mock.calls.map(([input, init]) => [String(input), init]),
		);
		expect(callsByUrl.get("https://ai-gateway.example/v4")).toEqual({
			method: "POST",
		});
		expect(callsByUrl.get("https://ai-gateway.example/nested")).toBeUndefined();
		expect(callsByUrl.get("https://telemetry.example/ping")).toBeUndefined();
		expect(
			(
				callsByUrl.get("https://app.example/api/bookings")?.headers as Record<
					string,
					string
				>
			)?.traceparent,
		).toMatch(/^00-/);
	});

	it("preserves parent span across withoutFetchCapture", async () => {
		const traceContext = createTraceContext();

		await runWithTestFetchCapture(traceContext, () =>
			withSpan("outer", () =>
				withoutFetchCapture(() => withSpan("inner", () => {})),
			),
		);

		const outer = traceContext.spans.find((s) => s.name === "outer")!;
		const inner = traceContext.spans.find((s) => s.name === "inner")!;
		expect(inner.parentSpanId).toBe(outer.spanId);
	});

	it("runs as a no-op outside an active test trace context", async () => {
		const result = await withSpan("outside", (span) => {
			span.updateName("ignored");
			span.setAttribute("a", 1);
			span.addEvent("e");
			span.setStatus({ code: "ok" });
			return 42;
		});
		expect(result).toBe(42);
	});

	it("publishes the runtime contract on globalThis and never overwrites a newer version", async () => {
		globalThis.fetch = vi
			.fn<typeof fetch>()
			.mockImplementation(async () => new Response("ok", { status: 200 }));
		const traceContext = createTraceContext();

		const globals = globalThis as Record<
			symbol,
			PlaywrightOtelRuntime | { version: number } | undefined
		>;
		const runtime = globals[PLAYWRIGHT_OTEL_RUNTIME_SYMBOL] as
			| PlaywrightOtelRuntime
			| undefined;
		expect(runtime?.version).toBe(1);

		await runWithTestFetchCapture(traceContext, () =>
			runtime!.withSpan(
				"Via symbol",
				async (span) => {
					span.setAttribute("agent.name", "verify");
					await fetch("https://llm.example/v1");
				},
				{ kind: "client", captureFetch: false },
			),
		);

		expect(traceContext.spans).toHaveLength(1);
		expect(traceContext.spans[0]).toEqual(
			expect.objectContaining({
				name: "Via symbol",
				kind: 3,
				attributes: { "agent.name": "verify" },
			}),
		);

		// A newer runtime version already on globalThis must not be downgraded.
		const futureRuntime = { version: 2 };
		const saved = globals[PLAYWRIGHT_OTEL_RUNTIME_SYMBOL];
		try {
			globals[PLAYWRIGHT_OTEL_RUNTIME_SYMBOL] = futureRuntime;
			expect(registerPlaywrightOtelRuntime()).toBe(futureRuntime);
			expect(globals[PLAYWRIGHT_OTEL_RUNTIME_SYMBOL]).toBe(futureRuntime);
		} finally {
			globals[PLAYWRIGHT_OTEL_RUNTIME_SYMBOL] = saved;
		}
	});
});

function createTraceContext(): TestTraceContext {
	return {
		traceId: generateTraceId(),
		rootSpanId: generateSpanId(),
		spans: [],
		requestContexts: new WeakMap(),
		addSpan(span) {
			this.spans.push(span);
		},
	};
}
