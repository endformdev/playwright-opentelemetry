import type { CaptureResult } from "posthog-js";
import { describe, expect, it } from "vitest";
import {
	createPostHogConfig,
	sanitizeEvent,
	sanitizeUrl,
	scrubSensitiveText,
	shouldCaptureException,
} from "./errorReporting";
import { TraceAccessError } from "./trace-info-loader/traceAccessError";

function makeEvent(overrides: Partial<CaptureResult> = {}): CaptureResult {
	return {
		uuid: "test-uuid",
		event: "$exception",
		properties: {
			$current_url: "https://trace.endform.dev/",
			$exception_list: [{ type: "Error", value: "Something broke" }],
		},
		...overrides,
	};
}

describe("sanitizeUrl", () => {
	it("strips trace sources, tokens, highlights, and hash while keeping display params", () => {
		const raw =
			"https://trace.endform.dev/?traceSource=https%3A%2F%2Fprivate.example.com%2Fv1%2Fabc&traceToken=secret-1&compareSource=https%3A%2F%2Fprivate.example.com%2Fv1%2Fdef&compareToken=secret-2&compareLabel=Baseline&highlight=span%3A123&view=player&theme=dark&action=expand#section";

		expect(sanitizeUrl(raw)).toBe(
			"https://trace.endform.dev/?view=player&theme=dark&action=expand",
		);
	});

	it("preserves pathname when no safe params are present", () => {
		expect(
			sanitizeUrl(
				"https://trace.endform.dev/viewer/?traceSource=https%3A%2F%2Fexample.com%2Ftrace.zip",
			),
		).toBe("https://trace.endform.dev/viewer/");
	});

	it("returns an empty string for unparseable URLs", () => {
		expect(sanitizeUrl("not a url")).toBe("");
	});
});

describe("scrubSensitiveText", () => {
	it("redacts traceToken, compareToken, traceSource, and compareSource query values", () => {
		const text =
			"Request failed for https://api.example.com/traces?traceToken=tok_123&traceSource=https%3A%2F%2Fprivate.internal&foo=bar and https://api.example.com/cmp?compareToken=cmp_456#hash";

		expect(scrubSensitiveText(text)).toBe(
			"Request failed for https://api.example.com/traces?traceToken=[redacted]&traceSource=[redacted]&foo=bar and https://api.example.com/cmp?compareToken=[redacted]#hash",
		);
	});

	it("strips private endpoint URL and response body from loadRemoteApi errors", () => {
		const text =
			"Failed to fetch trace data from https://internal.corp.example/v1/traces/abc/traces.json: 500 Internal error for tenant acme";

		expect(scrubSensitiveText(text)).toBe(
			"Failed to fetch trace data: HTTP 500",
		);
	});

	it("strips ZIP URLs from service worker not-found errors", () => {
		expect(
			scrubSensitiveText(
				"Trace ZIP not found: https://private.bucket.example/runs/123.zip?sig=secret",
			),
		).toBe("Trace ZIP not found");
	});

	it("leaves unrelated text untouched", () => {
		expect(scrubSensitiveText("Unexpected end of JSON input")).toBe(
			"Unexpected end of JSON input",
		);
	});
});

describe("shouldCaptureException", () => {
	it("skips TraceAccessError", () => {
		expect(
			shouldCaptureException(
				new TraceAccessError({ code: "token_expired", expiredAt: null }),
			),
		).toBe(false);
	});

	it("skips AbortError", () => {
		expect(
			shouldCaptureException(new DOMException("Aborted", "AbortError")),
		).toBe(false);
	});

	it("skips generic browser network TypeErrors", () => {
		expect(shouldCaptureException(new TypeError("Failed to fetch"))).toBe(
			false,
		);
		expect(shouldCaptureException(new TypeError("Load failed"))).toBe(false);
		expect(
			shouldCaptureException(
				new TypeError("NetworkError when attempting to fetch resource."),
			),
		).toBe(false);
	});

	it("captures unexpected runtime errors", () => {
		expect(
			shouldCaptureException(new TypeError("Cannot read properties of null")),
		).toBe(true);
		expect(shouldCaptureException(new Error("Invalid OTLP payload"))).toBe(
			true,
		);
		expect(shouldCaptureException("non-error throw")).toBe(true);
	});
});

describe("sanitizeEvent", () => {
	it("drops non-exception events", () => {
		expect(sanitizeEvent(makeEvent({ event: "$pageview" }))).toBeNull();
		expect(sanitizeEvent(makeEvent({ event: "$autocapture" }))).toBeNull();
		expect(sanitizeEvent(null)).toBeNull();
	});

	it("drops exception events that only contain ignored browser network or abort errors", () => {
		expect(
			sanitizeEvent(
				makeEvent({
					properties: {
						$exception_list: [{ type: "TypeError", value: "Failed to fetch" }],
					},
				}),
			),
		).toBeNull();

		expect(
			sanitizeEvent(
				makeEvent({
					properties: {
						$exception_list: [{ type: "AbortError", value: "Aborted" }],
					},
				}),
			),
		).toBeNull();
	});

	it("sanitizes all URL properties including $session_entry_url and scrubs endpoints/tokens without mutating input", () => {
		const input = makeEvent({
			properties: {
				$current_url:
					"https://trace.endform.dev/?traceSource=https%3A%2F%2Fsecret.example.com&traceToken=secret&view=player",
				$session_entry_url:
					"https://trace.endform.dev/?traceSource=https%3A%2F%2Fsecret.example.com&traceToken=entry_secret&theme=dark",
				$referrer:
					"https://endform.dev/org/123?traceToken=should-not-leak&theme=light",
				$exception_list: [
					{
						type: "Error",
						value:
							"Failed to fetch trace data from https://private.api.example/traces: 500 secret body",
					},
				],
			},
			$set_once: {
				$initial_current_url:
					"https://trace.endform.dev/?traceToken=initial_secret",
			},
		});

		const result = sanitizeEvent(input);

		expect(result).not.toBeNull();
		expect(result?.properties.$current_url).toBe(
			"https://trace.endform.dev/?view=player",
		);
		expect(result?.properties.$session_entry_url).toBe(
			"https://trace.endform.dev/?theme=dark",
		);
		expect(result?.properties.$referrer).toBe(
			"https://endform.dev/org/123?theme=light",
		);
		expect(result?.$set_once?.$initial_current_url).toBe(
			"https://trace.endform.dev/",
		);
		expect(result?.properties.$exception_list).toEqual([
			{
				type: "Error",
				value: "Failed to fetch trace data: HTTP 500",
			},
		]);
		expect(input.properties.$current_url).toContain("traceToken=secret");
		expect(input.properties.$session_entry_url).toContain(
			"traceToken=entry_secret",
		);
	});
});

describe("createPostHogConfig", () => {
	it("disables remote config, external scripts, and non-error capture", () => {
		const config = createPostHogConfig({
			apiHost: "/p5g",
			uiHost: "https://eu.posthog.com",
		});

		expect(config).toMatchObject({
			api_host: "/p5g",
			ui_host: "https://eu.posthog.com",
			persistence: "memory",
			person_profiles: "identified_only",
			advanced_disable_flags: true,
			disable_external_dependency_loading: true,
			autocapture: false,
			capture_pageview: false,
			capture_pageleave: false,
			capture_performance: false,
			capture_dead_clicks: false,
			capture_heatmaps: false,
			disable_session_recording: true,
			disable_surveys: true,
			disable_product_tours: true,
			disable_conversations: true,
			disable_web_experiments: true,
			disable_scroll_properties: true,
			capture_exceptions: true,
		});
	});
});
