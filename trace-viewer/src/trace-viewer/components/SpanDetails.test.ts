import { describe, expect, it } from "vitest";
import { formatAttributeValue, formatFullAttributeValue } from "../formatters";
import { extractAiSummary } from "./stepSpanStyles";

describe("extractAiSummary", () => {
	it("only marks attributes it actually rendered as consumed", () => {
		const result = extractAiSummary({
			"agent.name": "intent:generate",
			// Invalid types / empty values should NOT be hidden from raw Attributes:
			"agent.turn": "3",
			"ai.model": "",
			"ai.finish_reason": ["stop"],
			"ai.tokens.input": 1200,
			"ai.tokens.output": 340,
			"custom.extra": "keep-me",
		});

		expect(result).not.toBeNull();
		expect(result!.summary).toEqual({
			agent: "intent:generate",
			turn: undefined,
			model: undefined,
			tokens: "1,200 in / 340 out",
			finishReason: undefined,
			decision: undefined,
			reasoning: undefined,
		});
		expect([...result!.consumedKeys].sort()).toEqual([
			"agent.name",
			"ai.tokens.input",
			"ai.tokens.output",
		]);
		expect(result!.consumedKeys.has("agent.turn")).toBe(false);
		expect(result!.consumedKeys.has("ai.model")).toBe(false);
		expect(result!.consumedKeys.has("ai.finish_reason")).toBe(false);
	});

	it("supports OpenTelemetry gen_ai.* attributes as fallback", () => {
		const result = extractAiSummary({
			"gen_ai.agent.name": "checkout-agent",
			"gen_ai.request.model": "claude-sonnet-4-5",
			"gen_ai.usage.input_tokens": 500,
			"gen_ai.usage.output_tokens": 125,
			"gen_ai.response.finish_reasons": ["tool_calls"],
		});

		expect(result?.summary).toEqual({
			agent: "checkout-agent",
			turn: undefined,
			model: "claude-sonnet-4-5",
			tokens: "500 in / 125 out",
			finishReason: "tool_calls",
			decision: undefined,
			reasoning: undefined,
		});
		expect([...result!.consumedKeys].sort()).toEqual([
			"gen_ai.agent.name",
			"gen_ai.request.model",
			"gen_ai.response.finish_reasons",
			"gen_ai.usage.input_tokens",
			"gen_ai.usage.output_tokens",
		]);
	});
});

describe("formatFullAttributeValue", () => {
	it("preserves values longer than 200 characters without truncating", () => {
		const stack = "Error: boom\n" + "a".repeat(350);
		expect(formatAttributeValue(stack).length).toBe(203);
		expect(formatFullAttributeValue(stack)).toBe(stack);
		expect(formatFullAttributeValue(["line 1", "line 2"])).toBe(
			"line 1\nline 2",
		);
	});
});
