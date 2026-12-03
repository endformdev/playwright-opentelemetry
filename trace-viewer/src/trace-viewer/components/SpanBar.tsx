import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import type { SpanEvent } from "../../trace-data-loader/exportToSpans";
import { formatStepTitle } from "../../trace-data-loader/stepTitle";
import { useViewportContext } from "../contexts/ViewportContext";
import type { TimelineViewport } from "../viewport";
import { timeToViewportPosition } from "../viewport";
import { getSpanEventSeverity } from "./spanEventStyles";

/** Height of each span row in pixels */
export const ROW_HEIGHT = 28;
/** Height of a span bar within its row in pixels */
export const BAR_HEIGHT = 24;

/** Minimum width percentage to show text content inside span */
const MIN_VISIBLE_WIDTH_PERCENT = 2;

// ============================================================================
// Span Geometry Helpers
// ============================================================================

export interface SpanGeometry {
	/** Left position as percentage (0-100) */
	leftPercent: number;
	/** Width as percentage of viewport */
	widthPercent: number;
	/** Whether the span is wide enough to show text content */
	shouldShowContent: boolean;
}

/**
 * Calculate the geometry of a span bar based on its timing and the current viewport.
 */
export function calculateSpanGeometry(
	startOffset: number,
	duration: number,
	viewport: TimelineViewport,
): SpanGeometry {
	const leftPercent = timeToViewportPosition(startOffset, viewport) * 100;
	const rightPercent =
		timeToViewportPosition(startOffset + duration, viewport) * 100;
	const widthPercent = rightPercent - leftPercent;
	const shouldShowContent = widthPercent > MIN_VISIBLE_WIDTH_PERCENT;

	return {
		leftPercent,
		widthPercent,
		shouldShowContent,
	};
}

/**
 * Determine if a span should be highlighted based on search state.
 */
export function calculateHighlight(
	spanId: string,
	matchedSpanIds?: Set<string>,
	hoveredSearchSpanId?: string | null,
): boolean {
	// If hovering a specific search result, only highlight that one
	// Otherwise, highlight all matched spans
	return hoveredSearchSpanId
		? spanId === hoveredSearchSpanId
		: (matchedSpanIds?.has(spanId) ?? false);
}

// ============================================================================
// SpanBar Component
// ============================================================================

export interface SpanBarProps {
	id: string;
	name: string;
	/** Drawn after the name in a lighter monospace, e.g. a step's locator */
	subtitle?: string;
	startOffset: number;
	duration: number;
	row: number;
	color: string;
	isError?: boolean;
	/** The locked span: drawn with a focus ring above its neighbours */
	isFocused?: boolean;
	events?: SpanEvent[];
	/** Optional icon to display before the span name */
	icon?: JSX.Element;
	onHover?: (spanId: string | null) => void;
	matchedSpanIds?: Set<string>;
	hoveredSearchSpanId?: string | null;
}

export function SpanBar(props: SpanBarProps) {
	const { viewport } = useViewportContext();

	const geometry = () =>
		calculateSpanGeometry(props.startOffset, props.duration, viewport());

	const shouldHighlight = () =>
		calculateHighlight(
			props.id,
			props.matchedSpanIds,
			props.hoveredSearchSpanId,
		);

	const label = () =>
		formatStepTitle({ title: props.name, subtitle: props.subtitle });

	const displayText = () => {
		if (!geometry().shouldShowContent) {
			return null;
		}
		// Hidden instantly while the plot layer zooms, then faded back in.
		return (
			<span
				data-span-label
				class="flex min-w-0 items-center gap-1.5 transition-opacity duration-(--label-fade-in) group-data-[labels-hidden]/plot:opacity-0 group-data-[labels-hidden]/plot:transition-none"
			>
				{props.icon}
				<span class="truncate select-none">
					{props.name}
					<Show when={props.subtitle}>
						{(subtitle) => (
							<code class="ml-1.5 rounded-sm bg-black/25 px-1 py-px font-mono text-[11px] text-white antialiased">
								{subtitle()}
							</code>
						)}
					</Show>
				</span>
			</span>
		);
	};

	const eventLeftPercent = (event: SpanEvent) => {
		const eventViewportPercent =
			timeToViewportPosition(
				props.startOffset + event.timeOffsetMs,
				viewport(),
			) * 100;
		const spanGeometry = geometry();
		const percentWithinBar =
			((eventViewportPercent - spanGeometry.leftPercent) /
				spanGeometry.widthPercent) *
			100;
		return Math.max(0, Math.min(100, percentWithinBar));
	};

	return (
		<div
			role="listitem"
			aria-label={label()}
			data-span-id={props.id}
			data-span-name={label()}
			data-span-start-ms={props.startOffset}
			data-span-duration-ms={props.duration}
			data-span-end-ms={props.startOffset + props.duration}
			data-span-row={props.row}
			data-span-error={props.isError ? "true" : undefined}
			data-span-focused={props.isFocused ? "true" : undefined}
			class={[
				"absolute rounded-xs border-r border-surface-subtle text-xs flex items-center gap-1.5 text-white truncate cursor-pointer hover:brightness-110 select-none",
				{
					"ring-2 ring-brand-yellow ring-offset-1 ring-offset-surface-subtle":
						shouldHighlight() && !props.isFocused,
					"z-10 ring-2 ring-fill-primary ring-offset-2 ring-offset-surface shadow-md":
						props.isFocused,
					"px-2": geometry().shouldShowContent,
				},
			]}
			style={{
				left: `${geometry().leftPercent}%`,
				width: `${geometry().widthPercent}%`,
				top: `${props.row * ROW_HEIGHT}px`,
				height: `${BAR_HEIGHT}px`,
				"background-color": props.color,
			}}
			title={`${label()} (${props.duration}ms)`}
			onMouseEnter={() => props.onHover?.(props.id)}
			onMouseLeave={() => props.onHover?.(null)}
		>
			{displayText()}
			<For each={props.events ?? []}>
				{(event, index) => (
					<div
						data-testid="span-event-marker"
						data-span-event-name={event.name}
						data-span-event-index={index()}
						data-span-event-error={
							getSpanEventSeverity(event) === "error" ? "true" : undefined
						}
						class={[
							"absolute top-1 bottom-1 w-2 rounded-full border pointer-events-auto shadow-sm",
							{
								"bg-red-200/95 border-red-700/70":
									getSpanEventSeverity(event) === "error",
								"bg-amber-200/95 border-amber-700/70":
									getSpanEventSeverity(event) === "warning",
								"bg-white/75 border-black/20":
									getSpanEventSeverity(event) === "default",
							},
						]}
						style={{
							left: `${eventLeftPercent(event)}%`,
							"margin-left": "-4px",
						}}
						title={eventTooltip(event)}
					/>
				)}
			</For>
		</div>
	);
}

function eventTooltip(event: SpanEvent): string {
	const message =
		event.attributes["exception.message"] ?? event.attributes.message;
	return typeof message === "string" && message.length > 0
		? message
		: event.name;
}
