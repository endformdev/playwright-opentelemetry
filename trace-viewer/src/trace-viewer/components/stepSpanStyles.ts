import type { Span } from "../../trace-data-loader/exportToSpans";
import { getResourceColor, getResourceType } from "./browserResourceStyles";

export const NON_PLAYWRIGHT_STEP_COLOR = getResourceColor("other");
export const AI_SPAN_COLOR = "#0f766e";

/**
 * A clearly different hue for each depth, so nesting reads at a glance: blue
 * at the test, ending on aubergine before starting over. The aubergine is
 * lifted on dark, where it would sink into the panel behind it.
 */
const STEP_DEPTH_COLORS = [
	"#2f7bc8",
	"#4a4fc4",
	"#8b45bd",
	"#bf4fa6",
	"light-dark(#5a2a66, #7d5a86)",
];

export function getStepDepthColor(depth: number): string {
	return STEP_DEPTH_COLORS[depth % STEP_DEPTH_COLORS.length];
}

export function isPlaywrightStepSpan(span: Pick<Span, "name">): boolean {
	return (
		span.name === "playwright.test" || span.name === "playwright.test.step"
	);
}

export function isAiSpan(span: Pick<Span, "attributes">): boolean {
	return "ai.model" in span.attributes || "agent.name" in span.attributes;
}

export function getStepTimelineColor(span: Span, depth: number): string {
	if (isPlaywrightStepSpan(span)) {
		return getStepDepthColor(depth);
	}

	if (isAiSpan(span)) {
		return AI_SPAN_COLOR;
	}

	const resourceType = getResourceType(span);
	return resourceType === "fetch"
		? getResourceColor("fetch")
		: NON_PLAYWRIGHT_STEP_COLOR;
}
