import type { CaptureResult } from "posthog-js";
import { describe, expect, it } from "vitest";
import {
	sanitizeEvent,
	sanitizeUrl,
	scrubSensitiveTokens,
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

describe("scrubSensitiveTokens", () => {
	it("redacts traceToken and compareToken query values", () => {
		const text =
			"Failed to fetch https://api.example.com/traces?traceToken=tok_123&foo=bar and https://api.example.com/cmp?compareToken=cmp_456#hash";

		expect(scrubSensitiveTokens(text)).toBe(
			"Failed to fetch https://api.example.com/traces?traceToken=[redacted]&foo=bar and https://api.example.com/cmp?compareToken=[redacted]#hash",
		);
	});

	it("leaves unrelated text untouched", () => {
		expect(scrubSensitiveTokens("Unexpected end of JSON input")).toBe(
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

	it("sanitizes URL properties and scrubs tokens in exception values without mutating the input", () => {
		const input = makeEvent({
			properties: {
				$current_url:
					"https://trace.endform.dev/?traceSource=https%3A%2F%2Fsecret.example.com&traceToken=secret&view=player",
				$referrer:
					"https://endform.dev/org/123?traceToken=should-not-leak&theme=light",
				$exception_list: [
					{
						type: "Error",
						value:
							"Failed to fetch https://api.example.com/traces?traceToken=secret_val: 500",
					},
				],
			},
		});

		const result = sanitizeEvent(input);

		expect(result).not.toBeNull();
		expect(result?.properties.$current_url).toBe(
			"https://trace.endform.dev/?view=player",
		);
		expect(result?.properties.$referrer).toBe(
			"https://endform.dev/org/123?theme=light",
		);
		expect(result?.properties.$exception_list).toEqual([
			{
				type: "Error",
				value:
					"Failed to fetch https://api.example.com/traces?traceToken=[redacted]: 500",
			},
		]);
		expect(input.properties.$current_url).toContain("traceToken=secret");
	});
});
