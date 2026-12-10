import { describe, expect, it } from "vitest";
import type { Span } from "../../trace-data-loader/exportToSpans";
import {
	AI_SPAN_COLOR,
	getStepDepthColor,
	getStepTimelineColor,
	isAiSpan,
	isPlaywrightStepSpan,
	NON_PLAYWRIGHT_STEP_COLOR,
} from "./stepSpanStyles";

describe("step timeline span styles", () => {
	it("keeps Playwright step spans on depth-based colours", () => {
		const span = createSpan({
			name: "playwright.test.step",
			attributes: { "http.resource.type": "fetch" },
		});

		expect(isPlaywrightStepSpan(span)).toBe(true);
		expect(getStepTimelineColor(span, 2)).toBe(getStepDepthColor(2));
	});

	it("gives every step a different colour from the depth above it", () => {
		for (let depth = 0; depth < 12; depth++) {
			expect(getStepDepthColor(depth)).not.toBe(getStepDepthColor(depth + 1));
		}
	});

	it("uses browser fetch colour for worker fetch spans regardless of depth", () => {
		const span = createSpan({
			name: "HTTP GET",
			attributes: { "http.resource.type": "fetch" },
		});

		expect(getStepTimelineColor(span, 0)).toBe("#eb7820");
		expect(getStepTimelineColor(span, 4)).toBe("#eb7820");
	});

	it("uses dedicated teal colour for AI/agent spans regardless of depth", () => {
		const modelSpan = createSpan({
			name: "Model thinking",
			attributes: { "ai.model": "anthropic/claude-sonnet-4-5" },
		});
		const agentSpan = createSpan({
			name: "Verify loop",
			attributes: { "agent.name": "verify" },
		});

		expect(isAiSpan(modelSpan)).toBe(true);
		expect(isAiSpan(agentSpan)).toBe(true);
		expect(getStepTimelineColor(modelSpan, 0)).toBe(AI_SPAN_COLOR);
		expect(getStepTimelineColor(agentSpan, 4)).toBe(AI_SPAN_COLOR);
	});

	it("uses grey for future non-step non-fetch spans regardless of depth", () => {
		const span = createSpan({
			name: "custom.worker.span",
			attributes: {},
		});

		expect(getStepTimelineColor(span, 0)).toBe(NON_PLAYWRIGHT_STEP_COLOR);
		expect(getStepTimelineColor(span, 4)).toBe(NON_PLAYWRIGHT_STEP_COLOR);
	});
});

function createSpan(overrides: Partial<Span> = {}): Span {
	return {
		id: "span1",
		parentId: null,
		traceId: "trace1",
		name: "test.span",
		title: "Test Span",
		startOffsetMs: 0,
		durationMs: 100,
		kind: "internal",
		attributes: {},
		serviceName: "playwright-tests",
		...overrides,
	};
}
