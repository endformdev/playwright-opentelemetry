import type {
	AttributeValue,
	Span,
} from "../../trace-data-loader/exportToSpans";
import { getResourceColor, getResourceType } from "./browserResourceStyles";

export const NON_PLAYWRIGHT_STEP_COLOR = getResourceColor("other");
export const AI_SPAN_COLOR = "light-dark(#0f766e, #0d9488)";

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
	return (
		"ai.model" in span.attributes ||
		"agent.name" in span.attributes ||
		"gen_ai.request.model" in span.attributes ||
		"gen_ai.response.model" in span.attributes ||
		"gen_ai.agent.name" in span.attributes
	);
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

export interface AiSummary {
	agent?: string;
	turn?: number;
	model?: string;
	tokens?: string;
	finishReason?: string;
	decision?: string;
	reasoning?: string;
}

export interface ExtractedAiSummary {
	summary: AiSummary;
	consumedKeys: ReadonlySet<string>;
}

export function extractAiSummary(
	attributes: Record<string, AttributeValue>,
): ExtractedAiSummary | null {
	const consumedKeys = new Set<string>();
	const pickString = (...keys: string[]): string | undefined => {
		for (const key of keys) {
			const val = stringAttr(attributes[key]);
			if (val !== undefined) {
				consumedKeys.add(key);
				return val;
			}
		}
		return undefined;
	};
	const pickNumber = (...keys: string[]): number | undefined => {
		for (const key of keys) {
			const val = numberAttr(attributes[key]);
			if (val !== undefined) {
				consumedKeys.add(key);
				return val;
			}
		}
		return undefined;
	};
	const pickFinishReason = (): string | undefined => {
		const direct = pickString("ai.finish_reason");
		if (direct !== undefined) return direct;
		const genAi = attributes["gen_ai.response.finish_reasons"];
		if (Array.isArray(genAi) && genAi.length > 0) {
			const joined = genAi.filter((v) => v.length > 0).join(", ");
			if (joined.length > 0) {
				consumedKeys.add("gen_ai.response.finish_reasons");
				return joined;
			}
		}
		return undefined;
	};

	const agent = pickString("agent.name", "gen_ai.agent.name");
	const turn = pickNumber("agent.turn");
	const model = pickString(
		"ai.model",
		"gen_ai.response.model",
		"gen_ai.request.model",
	);
	const inputTokens = pickNumber(
		"ai.tokens.input",
		"gen_ai.usage.input_tokens",
	);
	const outputTokens = pickNumber(
		"ai.tokens.output",
		"gen_ai.usage.output_tokens",
	);
	const finishReason = pickFinishReason();
	const decision = pickString("agent.decision");
	const reasoning = pickString("ai.reasoning");

	const tokenParts: string[] = [];
	if (inputTokens !== undefined) {
		tokenParts.push(`${inputTokens.toLocaleString("en-US")} in`);
	}
	if (outputTokens !== undefined) {
		tokenParts.push(`${outputTokens.toLocaleString("en-US")} out`);
	}
	const tokens = tokenParts.length > 0 ? tokenParts.join(" / ") : undefined;

	if (consumedKeys.size === 0) {
		return null;
	}

	return {
		summary: {
			agent,
			turn,
			model,
			tokens,
			finishReason,
			decision,
			reasoning,
		},
		consumedKeys,
	};
}

function stringAttr(value: AttributeValue | undefined): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberAttr(value: AttributeValue | undefined): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}
