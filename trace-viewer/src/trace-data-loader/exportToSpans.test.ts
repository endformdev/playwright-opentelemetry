import { describe, expect, it } from "vitest";
import { otlpExportToSpans, otlpSpanToSpan } from "./exportToSpans";
import type { OtlpExport, OtlpSpan } from "./otlp";

describe("otlpSpanToSpan", () => {
	it("extracts basic span properties", () => {
		const span = createOtlpSpan({
			traceId: "abc123",
			spanId: "def456",
			name: "HTTP GET",
		});

		const result = otlpSpanToSpan(span, 500, "test-service"); // test started at 500ms

		expect(result.id).toBe("def456");
		expect(result.traceId).toBe("abc123");
		expect(result.name).toBe("HTTP GET");
		expect(result.serviceName).toBe("test-service");
	});

	it("calculates startOffsetMs relative to test start", () => {
		// Span starts at 2000ms, ends at 2500ms
		// In nanoseconds: 2000ms = 2,000,000,000 nanos (2e9)
		const span = createOtlpSpan({
			startTimeUnixNano: "2000000000", // 2000ms in nanos
			endTimeUnixNano: "2500000000", // 2500ms in nanos
		});

		// Test started at 1000ms (in milliseconds, matching what TestInfo provides)
		const testStartTimeMs = 1000;
		const result = otlpSpanToSpan(span, testStartTimeMs, "test-service");

		// startOffsetMs = 2000ms - 1000ms = 1000ms
		expect(result.startOffsetMs).toBe(1000);
		// durationMs = 2500ms - 2000ms = 500ms
		expect(result.durationMs).toBe(500);
	});

	it("handles parentSpanId", () => {
		const spanWithParent = createOtlpSpan({
			parentSpanId: "parent123",
		});
		const spanWithoutParent = createOtlpSpan({
			parentSpanId: undefined,
		});

		expect(otlpSpanToSpan(spanWithParent, 0, "test-service").parentId).toBe(
			"parent123",
		);
		expect(otlpSpanToSpan(spanWithoutParent, 0, "test-service").parentId).toBe(
			null,
		);
	});

	it("maps OTLP span kinds correctly", () => {
		const internalSpan = createOtlpSpan({ kind: 1 });
		const serverSpan = createOtlpSpan({ kind: 2 });
		const clientSpan = createOtlpSpan({ kind: 3 });
		const producerSpan = createOtlpSpan({ kind: 4 });
		const consumerSpan = createOtlpSpan({ kind: 5 });
		const unspecifiedSpan = createOtlpSpan({ kind: 0 });

		expect(otlpSpanToSpan(internalSpan, 0, "test-service").kind).toBe(
			"internal",
		);
		expect(otlpSpanToSpan(serverSpan, 0, "test-service").kind).toBe("server");
		expect(otlpSpanToSpan(clientSpan, 0, "test-service").kind).toBe("client");
		expect(otlpSpanToSpan(producerSpan, 0, "test-service").kind).toBe(
			"producer",
		);
		expect(otlpSpanToSpan(consumerSpan, 0, "test-service").kind).toBe(
			"consumer",
		);
		expect(otlpSpanToSpan(unspecifiedSpan, 0, "test-service").kind).toBe(
			"internal",
		); // defaults to internal
	});

	it("derives subtitle from agent.decision or ai.model when test.step.subtitle is absent", () => {
		const withDecision = createOtlpSpan({
			name: "Model thinking",
			attributes: [
				{ key: "agent.decision", value: { stringValue: "run" } },
				{ key: "ai.model", value: { stringValue: "claude-sonnet-4-5" } },
			],
		});
		const withModelOnly = createOtlpSpan({
			name: "Model thinking",
			attributes: [
				{ key: "ai.model", value: { stringValue: "claude-sonnet-4-5" } },
			],
		});
		const withExplicitSubtitle = createOtlpSpan({
			name: "Model thinking",
			attributes: [
				{ key: "test.step.subtitle", value: { stringValue: "explicit" } },
				{ key: "agent.decision", value: { stringValue: "run" } },
			],
		});

		expect(otlpSpanToSpan(withDecision, 0, "playwright-tests").subtitle).toBe(
			"run",
		);
		expect(otlpSpanToSpan(withModelOnly, 0, "playwright-tests").subtitle).toBe(
			"claude-sonnet-4-5",
		);
		expect(
			otlpSpanToSpan(withExplicitSubtitle, 0, "playwright-tests").subtitle,
		).toBe("explicit");

		const withMultilineDecision = createOtlpSpan({
			name: "Model thinking",
			attributes: [
				{
					key: "agent.decision",
					value: { stringValue: "  " + "x".repeat(100) + "\nsecond line" },
				},
			],
		});
		const multilineSubtitle = otlpSpanToSpan(
			withMultilineDecision,
			0,
			"playwright-tests",
		).subtitle;
		expect(multilineSubtitle).toBe("x".repeat(79) + "…");

		const withGenAiModel = createOtlpSpan({
			name: "chat",
			attributes: [
				{ key: "gen_ai.request.model", value: { stringValue: "gpt-5" } },
			],
		});
		expect(otlpSpanToSpan(withGenAiModel, 0, "backend").subtitle).toBe("gpt-5");
	});

	it("extracts title from test.step.title attribute", () => {
		const span = createOtlpSpan({
			name: "playwright.test.step",
			attributes: [
				{ key: "test.step.title", value: { stringValue: "Click button" } },
			],
		});

		const result = otlpSpanToSpan(span, 0, "test-service");

		expect(result.title).toBe("Click button");
		expect(result.name).toBe("playwright.test.step");
	});

	it("extracts title from test.case.title attribute", () => {
		const span = createOtlpSpan({
			name: "playwright.test",
			attributes: [
				{ key: "test.case.title", value: { stringValue: "should login" } },
			],
		});

		const result = otlpSpanToSpan(span, 0, "test-service");

		expect(result.title).toBe("should login");
	});

	it("falls back to span name when no title attribute", () => {
		const span = createOtlpSpan({
			name: "HTTP GET /api/users",
			attributes: [{ key: "http.method", value: { stringValue: "GET" } }],
		});

		const result = otlpSpanToSpan(span, 0, "test-service");

		expect(result.title).toBe("HTTP GET /api/users");
	});

	it("extracts route title from url.path for browser route spans", () => {
		const span = createOtlpSpan({
			name: "browser.route",
			attributes: [
				{ key: "browser.resource.type", value: { stringValue: "route" } },
				{ key: "url.path", value: { stringValue: "/docs/intro" } },
			],
		});

		const result = otlpSpanToSpan(span, 0, "playwright-browser");

		expect(result.title).toBe("/docs/intro");
	});

	it("flattens attributes to simple values", () => {
		const span = createOtlpSpan({
			attributes: [
				{ key: "string.attr", value: { stringValue: "hello" } },
				{ key: "int.attr", value: { intValue: 42 } },
				{ key: "double.attr", value: { doubleValue: 3.14 } },
				{ key: "bool.attr", value: { boolValue: true } },
				{
					key: "array.attr",
					value: {
						arrayValue: {
							values: [{ stringValue: "first" }, { stringValue: "second" }],
						},
					},
				},
			],
		});

		const result = otlpSpanToSpan(span, 0, "test-service");

		expect(result.attributes["string.attr"]).toBe("hello");
		expect(result.attributes["int.attr"]).toBe(42);
		expect(result.attributes["double.attr"]).toBe(3.14);
		expect(result.attributes["bool.attr"]).toBe(true);
		expect(result.attributes["array.attr"]).toEqual(["first", "second"]);
	});

	it("includes serviceName in result", () => {
		const span = createOtlpSpan({ name: "test.span" });

		const result = otlpSpanToSpan(span, 0, "playwright-browser");

		expect(result.serviceName).toBe("playwright-browser");
	});

	it("preserves span status", () => {
		const span = createOtlpSpan({
			status: { code: 2, message: "Expected button to be visible" },
		});

		const result = otlpSpanToSpan(span, 0, "test-service");

		expect(result.status).toEqual({
			code: 2,
			message: "Expected button to be visible",
		});
	});

	it("preserves span events with timing relative to the span", () => {
		const span = createOtlpSpan({
			startTimeUnixNano: "1000000000",
			endTimeUnixNano: "1300000000",
			events: [
				{
					name: "log",
					timeUnixNano: "1125000000",
					attributes: [
						{
							key: "message",
							value: { stringValue: "Console warning" },
						},
						{ key: "severity.text", value: { stringValue: "WARN" } },
					],
					droppedAttributesCount: 0,
				},
			],
		});

		const result = otlpSpanToSpan(span, 0, "test-service");

		expect(result.events).toEqual([
			{
				name: "log",
				timeOffsetMs: 125,
				attributes: {
					message: "Console warning",
					"severity.text": "WARN",
				},
			},
		]);
	});
});

describe("step titles", () => {
	const stepSpan = (attributes: Record<string, string>) =>
		otlpSpanToSpan(
			createOtlpSpan({
				name: "playwright.test.step",
				attributes: Object.entries(attributes).map(([key, value]) => ({
					key,
					value: { stringValue: value },
				})),
			}),
			0,
			"playwright-tests",
		);

	it("reads the subtitle the reporter recorded", () => {
		const span = stepSpan({
			"test.step.title": "Click",
			"test.step.subtitle": "getByRole('button')",
			"test.step.category": "pw:api",
		});

		expect(span.title).toBe("Click");
		expect(span.subtitle).toBe("getByRole('button')");
	});

	it("splits the locator off titles recorded without a subtitle", () => {
		const span = stepSpan({
			"test.step.title": `Expect "toBeVisible" getByText('No active subscription')`,
			"test.step.category": "expect",
		});

		expect(span.title).toBe(`Expect "toBeVisible"`);
		expect(span.subtitle).toBe("getByText('No active subscription')");
	});

	it("leaves user step titles whole", () => {
		const span = stepSpan({
			"test.step.title": "Check getByRole(button) works",
			"test.step.category": "test.step",
		});

		expect(span.title).toBe("Check getByRole(button) works");
		expect(span.subtitle).toBeUndefined();
	});
});

describe("otlpExportToSpans", () => {
	it("returns empty array for empty export", () => {
		const otlp: OtlpExport = { resourceSpans: [] };

		const result = otlpExportToSpans(otlp, 0);

		expect(result).toEqual([]);
	});

	it("extracts spans from nested structure", () => {
		const otlp: OtlpExport = {
			resourceSpans: [
				{
					resource: { attributes: [] },
					scopeSpans: [
						{
							scope: { name: "test", version: "1.0" },
							spans: [
								createOtlpSpan({ spanId: "span1", name: "span1" }),
								createOtlpSpan({ spanId: "span2", name: "span2" }),
							],
						},
					],
				},
			],
		};

		const result = otlpExportToSpans(otlp, 0);

		expect(result).toHaveLength(2);
		expect(result[0].id).toBe("span1");
		expect(result[1].id).toBe("span2");
	});

	it("extracts spans from multiple resourceSpans and scopeSpans", () => {
		const otlp: OtlpExport = {
			resourceSpans: [
				{
					resource: { attributes: [] },
					scopeSpans: [
						{
							scope: { name: "scope1", version: "1.0" },
							spans: [createOtlpSpan({ spanId: "s1" })],
						},
						{
							scope: { name: "scope2", version: "1.0" },
							spans: [createOtlpSpan({ spanId: "s2" })],
						},
					],
				},
				{
					resource: { attributes: [] },
					scopeSpans: [
						{
							scope: { name: "scope3", version: "1.0" },
							spans: [createOtlpSpan({ spanId: "s3" })],
						},
					],
				},
			],
		};

		const result = otlpExportToSpans(otlp, 0);

		expect(result).toHaveLength(3);
		expect(result.map((s) => s.id)).toContain("s1");
		expect(result.map((s) => s.id)).toContain("s2");
		expect(result.map((s) => s.id)).toContain("s3");
	});

	it("sorts spans by startOffsetMs", () => {
		const otlp: OtlpExport = {
			resourceSpans: [
				{
					resource: { attributes: [] },
					scopeSpans: [
						{
							scope: { name: "test", version: "1.0" },
							spans: [
								createOtlpSpan({
									spanId: "late",
									startTimeUnixNano: "3000000000", // 3000ms
									endTimeUnixNano: "3100000000",
								}),
								createOtlpSpan({
									spanId: "early",
									startTimeUnixNano: "1000000000", // 1000ms
									endTimeUnixNano: "1100000000",
								}),
								createOtlpSpan({
									spanId: "middle",
									startTimeUnixNano: "2000000000", // 2000ms
									endTimeUnixNano: "2100000000",
								}),
							],
						},
					],
				},
			],
		};

		const result = otlpExportToSpans(otlp, 0);

		expect(result[0].id).toBe("early");
		expect(result[1].id).toBe("middle");
		expect(result[2].id).toBe("late");
	});

	it("extracts service.name from resource attributes", () => {
		const otlp: OtlpExport = {
			resourceSpans: [
				{
					resource: {
						attributes: [
							{
								key: "service.name",
								value: { stringValue: "playwright-browser" },
							},
						],
					},
					scopeSpans: [
						{
							scope: { name: "test", version: "1.0" },
							spans: [createOtlpSpan({ spanId: "span1" })],
						},
					],
				},
			],
		};

		const result = otlpExportToSpans(otlp, 0);

		expect(result[0].serviceName).toBe("playwright-browser");
	});

	it("defaults to 'unknown' when service.name is missing", () => {
		const otlp: OtlpExport = {
			resourceSpans: [
				{
					resource: { attributes: [] },
					scopeSpans: [
						{
							scope: { name: "test", version: "1.0" },
							spans: [createOtlpSpan({ spanId: "span1" })],
						},
					],
				},
			],
		};

		const result = otlpExportToSpans(otlp, 0);

		expect(result[0].serviceName).toBe("unknown");
	});

	it("applies different service names to different resourceSpans", () => {
		const otlp: OtlpExport = {
			resourceSpans: [
				{
					resource: {
						attributes: [
							{
								key: "service.name",
								value: { stringValue: "playwright-browser" },
							},
						],
					},
					scopeSpans: [
						{
							scope: { name: "test", version: "1.0" },
							spans: [createOtlpSpan({ spanId: "browser-span" })],
						},
					],
				},
				{
					resource: {
						attributes: [
							{ key: "service.name", value: { stringValue: "external-api" } },
						],
					},
					scopeSpans: [
						{
							scope: { name: "test", version: "1.0" },
							spans: [createOtlpSpan({ spanId: "api-span" })],
						},
					],
				},
			],
		};

		const result = otlpExportToSpans(otlp, 0);

		const browserSpan = result.find((s) => s.id === "browser-span");
		const apiSpan = result.find((s) => s.id === "api-span");

		expect(browserSpan?.serviceName).toBe("playwright-browser");
		expect(apiSpan?.serviceName).toBe("external-api");
	});
});

function createOtlpSpan(overrides: Partial<OtlpSpan> = {}): OtlpSpan {
	return {
		traceId: "trace123",
		spanId: "span456",
		name: "test.span",
		kind: 1, // INTERNAL
		startTimeUnixNano: "1000000000", // 1000ms in nanos (1e9)
		endTimeUnixNano: "1100000000", // 1100ms in nanos
		attributes: [],
		droppedAttributesCount: 0,
		events: [],
		droppedEventsCount: 0,
		status: { code: 1 },
		links: [],
		droppedLinksCount: 0,
		...overrides,
	};
}
