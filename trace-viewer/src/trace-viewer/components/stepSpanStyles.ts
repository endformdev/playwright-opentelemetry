import type { Span } from "../../trace-data-loader/exportToSpans";
import { getResourceColor, getResourceType } from "./browserResourceStyles";

export const NON_PLAYWRIGHT_STEP_COLOR = "light-dark(#0f766e, #0d9488)";

/**
 * A clearly different hue for each depth, so nesting reads at a glance: blue
 * test root, then indigo, purple, magenta and rose as steps nest.
 */
const STEP_DEPTH_COLORS = [
	"#1d4ed8",
	"#4338ca",
	"#7c3aed",
	"#a21caf",
	"#be185d",
	"#9f1239",
];

export function getStepDepthColor(depth: number): string {
	return STEP_DEPTH_COLORS[depth % STEP_DEPTH_COLORS.length]!;
}

export function isPlaywrightStepSpan(span: Pick<Span, "name">): boolean {
	return (
		span.name === "playwright.test" || span.name.startsWith("playwright.test.")
	);
}

export function getStepTimelineColor(span: Span, depth: number): string {
	if (isPlaywrightStepSpan(span)) {
		return getStepDepthColor(depth);
	}

	const resourceType = getResourceType(span);
	return resourceType === "fetch"
		? getResourceColor("fetch")
		: NON_PLAYWRIGHT_STEP_COLOR;
}
