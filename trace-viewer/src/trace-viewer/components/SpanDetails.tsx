import { Dynamic, type JSX } from "@solidjs/web";
import { For, Show, untrack } from "solid-js";
import {
	type AttributeValue,
	isErrorSpan,
	type Span,
	type SpanEvent,
} from "../../trace-data-loader/exportToSpans";
import { formatAttributeValue, formatDuration } from "../formatters";
import type { HoveredSpan } from "../getElementsAtTime";
import { ArrowUpFromDot, ChevronRight } from "./icons";
import { getSpanEventSeverity } from "./spanEventStyles";
import { isAiSpan } from "./stepSpanStyles";
import { StepTitleText } from "./StepTitleText";

export interface SpanDetailsProps {
	hoveredSpan: HoveredSpan;
	testStartTimeMs: number;
	colorFn: (depth: number, span: Span) => string;
	isFocused: boolean;
	/**
	 * Whether an unfocused card shows its details. The focused card always
	 * does; the others start as a header line so the panel reads as an
	 * overview of everything happening at this moment.
	 */
	isExpanded: boolean;
	onToggleExpanded: () => void;
	/** Optional icon to display in header */
	icon?: JSX.Element;
	/** Optional override for display title */
	displayTitle?: string;
	/** Callback to navigate to a span without changing time position */
	onNavigateToSpan?: (spanId: string) => void;
}

export function SpanDetails(props: SpanDetailsProps) {
	// Each hovered span gets a card of its own, so it never changes under one.
	const { span, depth, parent } = untrack(() => props.hoveredSpan);
	const color = () =>
		isErrorSpan(span) ? "#dc2626" : props.colorFn(depth, span);
	const parentColor = () =>
		parent ? props.colorFn(parent.depth, parent.span) : "";
	const aiSpan = isAiSpan(span);
	const aiSummary = aiSpan ? extractAiSummary(span.attributes) : null;

	const formatAbsoluteTime = (offsetMs: number) => {
		const absoluteMs = props.testStartTimeMs + offsetMs;
		const absoluteDate = new Date(absoluteMs);
		const timeStr = absoluteDate.toLocaleTimeString("en-US", {
			hour12: false,
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		});
		const msStr = String(absoluteMs % 1000).padStart(3, "0");
		return `${timeStr}.${msStr}`;
	};

	const expanded = () => props.isFocused || props.isExpanded;
	// The focused card can't be collapsed, so its header stays plain text.
	const collapsible = () => !props.isFocused;

	const endOffsetMs = () => span.startOffsetMs + span.durationMs;

	const timeRangeDisplay = () =>
		`${formatDuration(span.startOffsetMs)} → ${formatDuration(endOffsetMs())}`;

	const absoluteTimeTooltip = () =>
		`Start: ${formatAbsoluteTime(span.startOffsetMs)}\nEnd: ${formatAbsoluteTime(endOffsetMs())}`;

	const attributeEntries = () => {
		return Object.entries(span.attributes).filter(
			([key]) =>
				!HEADER_ATTRIBUTES.has(key) &&
				(!aiSpan || !AI_SUMMARY_ATTRIBUTES.has(key)),
		);
	};

	const statusLabel = () => (isErrorSpan(span) ? "Error" : "OK");
	const eventAbsoluteOffsetMs = (event: SpanEvent) =>
		span.startOffsetMs + event.timeOffsetMs;

	const handleParentClick = () => {
		if (parent && props.onNavigateToSpan) {
			props.onNavigateToSpan(parent.span.id);
		}
	};

	return (
		<div
			data-span-id={span.id}
			data-expanded={expanded() ? "true" : "false"}
			data-focused={props.isFocused ? "true" : undefined}
			class={[
				"overflow-hidden rounded-md border bg-surface transition-all duration-150",
				{
					"border-hairline": !props.isFocused,
					"border-fill-selected ring-2 ring-hairline-info": props.isFocused,
				},
			]}
		>
			{/* Header: a tint of the span's colour, with the colour itself as a stripe */}
			<Dynamic
				component={collapsible() ? "button" : "div"}
				type={collapsible() ? "button" : undefined}
				aria-expanded={
					collapsible() ? (expanded() ? "true" : "false") : undefined
				}
				onClick={() => {
					if (collapsible()) props.onToggleExpanded();
				}}
				class={[
					"flex w-full items-start gap-2 border-l-4 px-3 py-2 text-left text-ink",
					{
						"cursor-pointer transition-[filter] hover:brightness-95":
							collapsible(),
					},
				]}
				style={{
					"border-left-color": color(),
					"background-color": `color-mix(in srgb, ${color()} 12%, var(--color-surface))`,
				}}
				data-testid="span-details-header"
			>
				<Show when={props.icon}>
					{(icon) => <span class="mt-0.5 flex-shrink-0">{icon()}</span>}
				</Show>
				<span class="block min-w-0 flex-1">
					<span
						class={[
							"block text-[13px] font-semibold leading-snug",
							{
								truncate: !expanded(),
								"break-words": expanded(),
							},
						]}
						data-testid="span-details-title"
					>
						<StepTitleText
							title={props.displayTitle ?? span.title}
							emphasisColor={`color-mix(in srgb, ${color()} 65%, var(--color-ink))`}
						/>
					</span>
					<Show when={!props.displayTitle && span.subtitle}>
						{(subtitle) => (
							<span
								class={[
									"mt-0.5 block font-mono text-xs leading-snug text-ink-secondary",
									{
										truncate: !expanded(),
										"wrap-anywhere": expanded(),
									},
								]}
								title={subtitle()}
								data-testid="span-details-subtitle"
							>
								{subtitle()}
							</span>
						)}
					</Show>
				</span>
				<Show when={collapsible()}>
					<span class="flex flex-shrink-0 items-center gap-1 pt-px font-mono text-[11px] tabular-nums text-ink-muted">
						{formatDuration(span.durationMs)}
						<ChevronRight
							size={14}
							aria-hidden="true"
							class={[
								"transition-transform duration-150",
								{ "rotate-90": expanded() },
							]}
						/>
					</span>
				</Show>
			</Dynamic>

			{/* Details */}
			<Show when={expanded()}>
				<div
					class="bg-surface-subtle px-3 py-2 space-y-2 text-xs"
					data-testid="span-details-body"
				>
					<Show when={isErrorSpan(span)}>
						<div class="rounded border border-hairline-danger bg-surface-danger px-2 py-1.5 text-ink-danger-strong">
							<div class="font-semibold">Error</div>
							<Show when={span.status?.message}>
								{(message) => (
									<div
										class="mt-0.5 whitespace-pre-wrap break-words font-mono"
										data-testid="span-error-message"
									>
										{message()}
									</div>
								)}
							</Show>
						</div>
					</Show>

					{/* Timing info - responsive single row that wraps on small widths */}
					<div class="flex flex-wrap items-baseline gap-x-4 gap-y-1">
						<span>
							<span class="text-ink-muted">Duration: </span>
							<span class="font-mono text-ink">
								{formatDuration(span.durationMs)}
							</span>
						</span>
						<span class="cursor-help" title={absoluteTimeTooltip()}>
							<span class="text-ink-muted">Time: </span>
							<span class="font-mono text-ink-muted">{timeRangeDisplay()}</span>
						</span>
					</div>

					{/* Other span info */}
					<div class="flex flex-wrap items-start gap-x-4 gap-y-2">
						{/* Kind field */}
						<div class="flex gap-x-3 items-baseline">
							<span class="text-ink-muted">Kind:</span>
							<span class="text-ink capitalize">{span.kind}</span>
						</div>

						<div class="flex gap-x-3 items-baseline">
							<span class="text-ink-muted">Status:</span>
							<span
								class={[
									"capitalize",
									{
										"text-ink-danger-strong font-semibold": isErrorSpan(span),
										"text-ink": !isErrorSpan(span),
									},
								]}
							>
								{statusLabel()}
							</span>
						</div>

						{/* Parent navigation chip - shows on right side when space allows, wraps below otherwise */}
						<Show when={parent}>
							<div class="flex items-center gap-1.5 ml-auto">
								<span class="text-ink-muted">Parent:</span>
								<button
									type="button"
									data-parent-span-id={parent!.span.id}
									onClick={handleParentClick}
									class="flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium transition-opacity hover:opacity-80"
									style={{ "background-color": parentColor(), color: "white" }}
									title={`Go to parent: ${parent!.span.title}`}
								>
									<ArrowUpFromDot size={12} />
									<span class="truncate max-w-[150px]">
										{parent!.span.title}
									</span>
								</button>
							</div>
						</Show>
					</div>

					{/* Span Name - separate section if different from title */}
					<Show when={span.name !== span.title}>
						<div class="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1">
							<span class="text-ink-muted">Span Name:</span>
							<span class="font-mono text-ink">{span.name}</span>
						</div>
					</Show>

					{/* AI / Agent summary */}
					<Show when={aiSummary}>
						{(summary) => (
							<div
								class="border-t border-hairline pt-2 mt-2 space-y-2"
								data-testid="span-ai-summary"
							>
								<div class="flex flex-wrap items-baseline gap-x-4 gap-y-1">
									<Show when={summary().agent}>
										{(agent) => (
											<span>
												<span class="text-ink-muted">Agent: </span>
												<span class="font-mono text-ink">{agent()}</span>
											</span>
										)}
									</Show>
									<Show when={summary().turn !== undefined}>
										<span>
											<span class="text-ink-muted">Turn: </span>
											<span class="font-mono text-ink">{summary().turn}</span>
										</span>
									</Show>
									<Show when={summary().model}>
										{(model) => (
											<span>
												<span class="text-ink-muted">Model: </span>
												<span class="font-mono text-ink break-all">
													{model()}
												</span>
											</span>
										)}
									</Show>
									<Show when={summary().tokens}>
										{(tokens) => (
											<span>
												<span class="text-ink-muted">Tokens: </span>
												<span class="font-mono text-ink">{tokens()}</span>
											</span>
										)}
									</Show>
									<Show when={summary().finishReason}>
										{(reason) => (
											<span>
												<span class="text-ink-muted">Finish: </span>
												<span class="font-mono text-ink">{reason()}</span>
											</span>
										)}
									</Show>
								</div>
								<Show when={summary().decision}>
									{(decision) => (
										<div>
											<div class="text-ink-muted mb-0.5">Decision:</div>
											<div class="whitespace-pre-wrap break-words font-mono text-ink pl-2">
												{decision()}
											</div>
										</div>
									)}
								</Show>
								<Show when={summary().reasoning}>
									{(reasoning) => (
										<div>
											<div class="text-ink-muted mb-1">Reasoning:</div>
											<div
												class="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-hairline bg-surface px-2 py-1.5 font-mono text-ink"
												data-testid="span-ai-reasoning"
											>
												{reasoning()}
											</div>
										</div>
									)}
								</Show>
							</div>
						)}
					</Show>

					{/* Events */}
					<Show when={(span.events ?? []).length > 0}>
						<div class="border-t border-hairline pt-2 mt-2">
							<div class="text-ink-muted mb-1">Events:</div>
							<div class="space-y-2 pl-2">
								<For each={span.events ?? []}>
									{(event, index) => (
										<div
											data-testid="span-event-card"
											data-span-event-name={event.name}
											data-span-event-index={index()}
											data-span-event-error={
												getSpanEventSeverity(event) === "error"
													? "true"
													: undefined
											}
											class={[
												"rounded border px-2 py-1.5",
												{
													"border-hairline-danger bg-surface-danger":
														getSpanEventSeverity(event) === "error",
													"border-hairline-warning bg-surface-warning":
														getSpanEventSeverity(event) === "warning",
													"border-hairline bg-surface":
														getSpanEventSeverity(event) === "default",
												},
											]}
										>
											<div class="flex items-baseline justify-between gap-2">
												<div class="font-semibold text-ink">{event.name}</div>
												<div class="font-mono text-ink-muted">
													{formatDuration(eventAbsoluteOffsetMs(event))}
												</div>
											</div>
											<Show when={eventMessage(event)}>
												{(message) => (
													<div class="mt-1 whitespace-pre-wrap break-words font-mono text-ink">
														{message()}
													</div>
												)}
											</Show>
											<Show when={eventAttributeEntries(event).length > 0}>
												<div class="mt-1 grid grid-cols-[auto,1fr] gap-x-3 gap-y-1">
													<For each={eventAttributeEntries(event)}>
														{([key, value]) => (
															<AttributeRow attrKey={key} value={value} />
														)}
													</For>
												</div>
											</Show>
										</div>
									)}
								</For>
							</div>
						</div>
					</Show>

					{/* Attributes */}
					<Show when={attributeEntries().length > 0}>
						<div class="border-t border-hairline pt-2 mt-2">
							<div class="text-ink-muted mb-1">Attributes:</div>
							<div class="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 pl-2">
								<For each={attributeEntries()}>
									{([key, value]) => (
										<AttributeRow attrKey={key} value={value} />
									)}
								</For>
							</div>
						</div>
					</Show>
				</div>
			</Show>
		</div>
	);
}

const LONG_ATTRIBUTE_LENGTH = 100;

function AttributeRow(props: { attrKey: string; value: AttributeValue }) {
	const formatted = () => formatAttributeValue(props.value);
	const isBlock = () =>
		formatted().includes("\n") || formatted().length > LONG_ATTRIBUTE_LENGTH;

	return (
		<Show
			when={isBlock()}
			fallback={
				<>
					<span class="text-ink-muted truncate" title={props.attrKey}>
						{props.attrKey}:
					</span>
					<span
						class="font-mono text-ink break-all"
						title={String(props.value)}
					>
						{formatted()}
					</span>
				</>
			}
		>
			<div class="col-span-2 space-y-0.5">
				<div class="text-ink-muted truncate" title={props.attrKey}>
					{props.attrKey}:
				</div>
				<div class="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-hairline bg-surface px-2 py-1 font-mono text-ink">
					{formatted()}
				</div>
			</div>
		</Show>
	);
}

interface AiSummary {
	agent?: string;
	turn?: number;
	model?: string;
	tokens?: string;
	finishReason?: string;
	decision?: string;
	reasoning?: string;
}

function extractAiSummary(
	attributes: Record<string, AttributeValue>,
): AiSummary | null {
	const agent = stringAttr(attributes["agent.name"]);
	const turn = numberAttr(attributes["agent.turn"]);
	const model = stringAttr(attributes["ai.model"]);
	const inputTokens = numberAttr(attributes["ai.tokens.input"]);
	const outputTokens = numberAttr(attributes["ai.tokens.output"]);
	const finishReason = stringAttr(attributes["ai.finish_reason"]);
	const decision = stringAttr(attributes["agent.decision"]);
	const reasoning = stringAttr(attributes["ai.reasoning"]);

	const tokenParts: string[] = [];
	if (inputTokens !== undefined) {
		tokenParts.push(`${inputTokens.toLocaleString("en-US")} in`);
	}
	if (outputTokens !== undefined) {
		tokenParts.push(`${outputTokens.toLocaleString("en-US")} out`);
	}
	const tokens = tokenParts.length > 0 ? tokenParts.join(" / ") : undefined;

	if (
		!agent &&
		turn === undefined &&
		!model &&
		!tokens &&
		!finishReason &&
		!decision &&
		!reasoning
	) {
		return null;
	}

	return {
		agent,
		turn,
		model,
		tokens,
		finishReason,
		decision,
		reasoning,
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

/** Shown in the card header, so left out of the attribute list */
const HEADER_ATTRIBUTES = new Set([
	"test.step.title",
	"test.step.subtitle",
	"test.case.title",
]);

/** Shown in the AI summary section, so left out of the raw attribute list */
const AI_SUMMARY_ATTRIBUTES = new Set([
	"agent.name",
	"agent.turn",
	"agent.decision",
	"ai.model",
	"ai.tokens.input",
	"ai.tokens.output",
	"ai.finish_reason",
	"ai.reasoning",
]);

function eventMessage(event: SpanEvent): string | undefined {
	const message =
		event.attributes["exception.message"] ?? event.attributes.message;
	return typeof message === "string" && message.length > 0
		? message
		: undefined;
}

function eventAttributeEntries(event: SpanEvent) {
	return Object.entries(event.attributes).filter(
		([key]) => key !== "exception.message" && key !== "message",
	);
}
