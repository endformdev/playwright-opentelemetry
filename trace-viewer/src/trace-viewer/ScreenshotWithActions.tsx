import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { ScreenshotInfo, TraceAction } from "../trace-info-loader";
import type { ActionHoldPhase } from "./actionHolds";
import {
	findActionOverlay,
	type KeyOverlayEntry,
	placeActionOverlay,
	placeContainedImage,
	type Size,
} from "./actionOverlay";
import { formatKeyCaps, formatKeyTrailLabel } from "./keyOverlay";

/** The colour of an action, and of one that failed */
const ACTION_COLOR = "#2563eb";
const FAILED_COLOR = "#dc2626";
/** Drawn under every stroke, so it shows on dark pages and light ones alike */
const HALO_COLOR = "#ffffff";
/** The radius of the disc around the point input landed on */
const POINT_RADIUS = 12;
/** How far out the ring that closes in on that point starts, while aiming */
const AIM_RING_REACH = 16;
/** How far past the disc the ring spreads once the input has landed */
const LANDED_RING_REACH = 20;
/** Images narrower than this (e.g. comparison panes) use compact keycaps */
const COMPACT_HUD_WIDTH_PX = 520;

/**
 * A screenshot with what the test did at that moment drawn over it: the
 * point a click landed on, the element it was for, the element a fill typed
 * into, or the keys pressed in a lower-third frosted keycap HUD. The drawing
 * takes no clicks and leaves out spatial marks wherever they can't be placed,
 * such as on frames that don't say how large the page was.
 *
 * While playback holds on an action it is drawn in two parts. First where it
 * is about to land: the element outlined, a ring closing in on the point, or
 * the keycaps poised. Then the mark itself, with a ring spreading from the
 * point, the element lighting up, or the keycaps depressing to show the input
 * going in.
 */
export function ScreenshotWithActions(props: {
	screenshot: ScreenshotInfo;
	actions: TraceAction[];
	/** The moment the screenshot is on show for, in the screenshots' clock */
	atMs: number;
	/** The hold playback is waiting at, when it is on one of these actions */
	held?: ActionHoldPhase | null;
	alt: string;
	onImageLoad?: (image: HTMLImageElement) => void;
}) {
	const [boxSize, setBoxSize] = createSignal<Size>({ width: 0, height: 0 });
	const observer = new ResizeObserver(([entry]) => {
		if (!entry) return;
		const { width, height } = entry.contentRect;
		setBoxSize({ width, height });
	});
	onCleanup(() => observer.disconnect());

	// The image keeps showing the frame before until the next has loaded, so
	// the drawing goes by the frame that is actually on screen.
	const [loaded, setLoaded] = createSignal<{
		screenshot: ScreenshotInfo;
		size: Size;
	} | null>(null);

	const drawing = createMemo(() => {
		const shown = loaded();
		if (!shown) return null;
		const { screenshot, size } = shown;
		const { viewportWidth, viewportHeight } = screenshot;
		const viewport =
			viewportWidth !== undefined && viewportHeight !== undefined
				? { width: viewportWidth, height: viewportHeight }
				: null;
		const overlay = findActionOverlay(
			props.actions,
			screenshot.pageId,
			props.atMs,
			props.held,
		);
		const image = placeContainedImage(boxSize(), size);
		if (!overlay || !image) return null;
		const placed = placeActionOverlay(overlay, viewport, image);
		return placed ? { image, overlay: placed } : null;
	});

	return (
		<div
			ref={(element) => observer.observe(element)}
			class="relative h-full w-full"
		>
			<img
				src={props.screenshot.url}
				alt={props.alt}
				data-screenshot-timestamp={props.screenshot.timestamp}
				data-page-id={props.screenshot.pageId}
				class="h-full w-full select-none object-contain drop-shadow-md"
				draggable="false"
				onLoad={(event) => {
					const image = event.currentTarget;
					setLoaded({
						screenshot: props.screenshot,
						size: { width: image.naturalWidth, height: image.naturalHeight },
					});
					props.onImageLoad?.(image);
				}}
			/>
			<Show when={drawing()}>
				{(drawn) => {
					const hold = () => drawn().overlay.hold;
					// Aiming, the action hasn't happened yet, so nor has it failed.
					const aiming = () => hold()?.phase === "aim";
					const failed = () => drawn().overlay.failed && !aiming();
					/** How far through the hold after the input, or null outside it */
					const landed = () => {
						const current = hold();
						return current?.phase === "landed" ? current.progress : null;
					};
					const color = () => (failed() ? FAILED_COLOR : ACTION_COLOR);
					const hasPointer = () => Boolean(drawn().overlay.point) && !failed();
					// The element is the subject until a point lands on it.
					const boxLeads = () => !hasPointer() || aiming();
					/** The mark comes up while aiming, then fades as time moves on */
					const opacity = () => {
						const current = hold();
						return current?.phase === "aim"
							? 0.4 + 0.6 * current.progress
							: drawn().overlay.opacity;
					};
					/** An element without a point lights up as the input goes in */
					const boxFlash = () => {
						const progress = landed();
						return progress === null || hasPointer() ? 0 : 0.2 * (1 - progress);
					};
					const hasSpatial = () =>
						Boolean(drawn().overlay.box || drawn().overlay.point);
					return (
						<div
							class="pointer-events-none absolute overflow-hidden select-none"
							style={{
								left: `${drawn().image.x}px`,
								top: `${drawn().image.y}px`,
								width: `${drawn().image.width}px`,
								height: `${drawn().image.height}px`,
							}}
							aria-hidden="true"
							data-testid="action-overlay"
							data-method={drawn().overlay.method}
							data-failed={drawn().overlay.failed ? "" : undefined}
							data-hold-phase={hold()?.phase}
						>
							<Show when={hasSpatial()}>
								<svg
									class="absolute inset-0 h-full w-full overflow-hidden"
									viewBox={`0 0 ${drawn().image.width} ${drawn().image.height}`}
								>
									<Show when={drawn().overlay.box}>
										{(box) => (
											<g data-testid="action-overlay-box" opacity={opacity()}>
												<rect
													x={box().x}
													y={box().y}
													width={box().width}
													height={box().height}
													rx="3"
													fill="none"
													stroke={HALO_COLOR}
													stroke-width={boxLeads() ? "2.5" : "2"}
													stroke-opacity={boxLeads() ? "0.45" : "0.35"}
												/>
												<rect
													x={box().x}
													y={box().y}
													width={box().width}
													height={box().height}
													rx="3"
													fill={color()}
													fill-opacity={(boxLeads() ? 0.07 : 0.05) + boxFlash()}
													stroke={color()}
													stroke-width={boxLeads() ? "1.5" : "1"}
													stroke-opacity={boxLeads() ? "0.85" : "0.65"}
													stroke-dasharray={failed() ? "6 4" : undefined}
												/>
											</g>
										)}
									</Show>
									<Show when={drawn().overlay.point}>
										{(point) => (
											<g opacity={opacity()}>
												<Show when={drawn().overlay.dragFrom}>
													{(from) => (
														<g data-testid="action-overlay-drag">
															<line
																x1={from().x}
																y1={from().y}
																x2={point().x}
																y2={point().y}
																stroke={HALO_COLOR}
																stroke-width="4"
																stroke-opacity="0.65"
																stroke-linecap="round"
															/>
															<line
																x1={from().x}
																y1={from().y}
																x2={point().x}
																y2={point().y}
																stroke={color()}
																stroke-width="2"
																stroke-linecap="round"
																stroke-dasharray="1 6"
															/>
															<circle
																cx={from().x}
																cy={from().y}
																r="4.5"
																fill={HALO_COLOR}
																stroke={color()}
																stroke-width="1.5"
															/>
														</g>
													)}
												</Show>
												<Show
													when={!aiming()}
													fallback={
														<Ring
															x={point().x}
															y={point().y}
															r={
																POINT_RADIUS +
																AIM_RING_REACH * (1 - (hold()?.progress ?? 1))
															}
															color={color()}
															testId="action-overlay-aim"
														/>
													}
												>
													<Show when={!failed() && landed() !== null}>
														<g opacity={1 - (landed() ?? 1)}>
															<Ring
																x={point().x}
																y={point().y}
																r={
																	POINT_RADIUS +
																	LANDED_RING_REACH * (landed() ?? 1)
																}
																color={color()}
																testId="action-overlay-landed"
															/>
														</g>
													</Show>
													<g data-testid="action-overlay-point">
														<circle
															cx={point().x}
															cy={point().y}
															r={POINT_RADIUS}
															fill={color()}
															fill-opacity="0.18"
														/>
														<Show
															when={failed()}
															fallback={
																<circle
																	cx={point().x}
																	cy={point().y}
																	r="4.5"
																	fill={color()}
																	stroke={HALO_COLOR}
																	stroke-width="1.5"
																/>
															}
														>
															<FailedMark x={point().x} y={point().y} />
														</Show>
													</g>
												</Show>
											</g>
										)}
									</Show>
								</svg>
							</Show>
							<Show when={drawn().overlay.keys}>
								{(keys) => (
									<KeyOverlayHud
										keys={keys()}
										opacity={drawn().overlay.opacity}
										failed={failed()}
										hold={hold()}
										compact={drawn().image.width < COMPACT_HUD_WIDTH_PX}
									/>
								)}
							</Show>
						</div>
					);
				}}
			</Show>
		</div>
	);
}

/**
 * Lower-third keycap HUD in Endform Blue flat slate showing the active key or
 * chord, a repeat badge (`×3`) when the same key is hit rapidly, and a compact
 * trail of recent keys during fast bursts.
 */
function KeyOverlayHud(props: {
	keys: KeyOverlayEntry[];
	opacity: number;
	failed: boolean;
	hold?: { phase: "aim" | "landed"; progress: number };
	compact: boolean;
}) {
	const active = () => props.keys[props.keys.length - 1];
	const trail = () => props.keys.slice(0, -1);
	const activeCaps = () => {
		const entry = active();
		return entry ? formatKeyCaps(entry.key) : [];
	};
	const isBurstContinuation = () =>
		trail().length > 0 || (active()?.count ?? 1) > 1;
	/**
	 * The first key of a burst eases into place while aiming; subsequent keys
	 * in the same burst keep the HUD solid so rapid sequences never flicker.
	 */
	const hudOpacity = () => {
		const currentHold = props.hold;
		if (currentHold?.phase === "aim") {
			return isBurstContinuation() ? 1 : 0.55 + 0.45 * currentHold.progress;
		}
		return props.opacity;
	};
	const enterOffsetPx = () => {
		const currentHold = props.hold;
		if (currentHold?.phase === "aim" && !isBurstContinuation()) {
			return (1 - currentHold.progress) * 4;
		}
		return 0;
	};
	/** Nudges down on impact when input lands, then returns over the hold */
	const press = () => {
		const currentHold = props.hold;
		if (currentHold?.phase !== "landed") return 0;
		return Math.max(0, 1 - currentHold.progress * 1.4);
	};
	const isLandedFlash = () => !props.failed && press() > 0.15;

	return (
		<Show when={active()}>
			{(current) => (
				<div
					data-testid="action-overlay-keys"
					data-key={current().key}
					data-key-count={current().count}
					class="absolute left-1/2 flex max-w-[calc(100%-16px)] items-center"
					style={{
						bottom: props.compact ? "10px" : "clamp(12px, 5%, 24px)",
						transform: `translate(-50%, ${enterOffsetPx()}px)`,
						opacity: hudOpacity(),
						padding: props.compact ? "4px 6px" : "6px 9px",
						gap: props.compact ? "5px" : "6px",
						"border-radius": props.compact ? "8px" : "9.6px",
						background: props.failed
							? "rgba(69, 10, 10, 0.94)"
							: "rgba(16, 24, 40, 0.94)",
						border: props.failed
							? "1px solid rgba(248, 113, 113, 0.45)"
							: "1px solid #364153",
						"box-shadow":
							"0 8px 20px rgba(3, 7, 18, 0.24), 0 0 0 1px rgba(255, 255, 255, 0.14)",
						"backdrop-filter": "blur(8px)",
						"-webkit-backdrop-filter": "blur(8px)",
					}}
				>
					<For each={trail()}>
						{(entry) => (
							<>
								<span
									data-testid="action-overlay-key-trail"
									class="inline-flex items-center gap-1 whitespace-nowrap font-mono font-medium tabular-nums"
									style={{
										"font-size": props.compact ? "10px" : "11.5px",
										padding: props.compact ? "2px 5px" : "3px 6px",
										"border-radius": "5px",
										color: props.failed
											? "rgba(254, 202, 202, 0.8)"
											: "#99a1af",
										background: props.failed
											? "rgba(127, 29, 29, 0.55)"
											: "#161f2f",
									}}
								>
									<span>{formatKeyTrailLabel(entry.key)}</span>
									<Show when={entry.count > 1}>
										<span>×{entry.count}</span>
									</Show>
								</span>
								<span
									class="font-medium"
									style={{
										"font-size": props.compact ? "10px" : "11px",
										color: props.failed
											? "rgba(252, 165, 165, 0.45)"
											: "#4a5565",
									}}
								>
									›
								</span>
							</>
						)}
					</For>
					<span class="inline-flex items-center" style={{ gap: "4px" }}>
						<For each={activeCaps()}>
							{(label, index) => (
								<>
									<Show when={index() > 0}>
										<span
											class="font-mono font-medium"
											style={{
												"font-size": props.compact ? "9.5px" : "10.5px",
												color: props.failed
													? "rgba(252, 165, 165, 0.7)"
													: "#99a1af",
											}}
										>
											+
										</span>
									</Show>
									<kbd
										data-testid="action-overlay-keycap"
										class="inline-flex items-center justify-center whitespace-nowrap font-mono font-medium text-white"
										style={{
											"min-width": props.compact ? "23px" : "28px",
											height: props.compact ? "23px" : "28px",
											padding: props.compact ? "0 6px" : "0 8px",
											"border-radius": "5.5px",
											"font-size": props.compact ? "11px" : "12.5px",
											"line-height": 1,
											background: props.failed
												? "#7f1d1d"
												: isLandedFlash()
													? "#1d4ed8"
													: "#1e2939",
											border: props.failed
												? "1px solid rgba(252, 165, 165, 0.45)"
												: isLandedFlash()
													? "1px solid #60a5fa"
													: "1px solid #364153",
											transform: `translateY(${press()}px)`,
										}}
									>
										{label}
									</kbd>
								</>
							)}
						</For>
					</span>
					<Show when={current().count > 1}>
						<span
							data-testid="action-overlay-key-count"
							class="inline-flex items-center justify-center rounded-full font-mono font-semibold tabular-nums text-white"
							style={{
								height: props.compact ? "18px" : "21px",
								"font-size": props.compact ? "10px" : "11px",
								padding: props.compact ? "0 5.5px" : "0 6.5px",
								background: props.failed ? FAILED_COLOR : ACTION_COLOR,
								transform: `scale(${1 + press() * 0.06})`,
							}}
						>
							×{current().count}
						</span>
					</Show>
					<Show when={props.failed}>
						<span
							class="font-bold"
							style={{
								"font-size": props.compact ? "11px" : "12px",
								color: "#fca5a5",
							}}
						>
							✕
						</span>
					</Show>
				</div>
			)}
		</Show>
	);
}

/** A ring around the point input lands on, over a halo. */
function Ring(props: {
	x: number;
	y: number;
	r: number;
	color: string;
	testId: string;
}) {
	return (
		<g data-testid={props.testId}>
			<circle
				cx={props.x}
				cy={props.y}
				r={props.r}
				fill="none"
				stroke={HALO_COLOR}
				stroke-width="4"
				stroke-opacity="0.6"
			/>
			<circle
				cx={props.x}
				cy={props.y}
				r={props.r}
				fill="none"
				stroke={props.color}
				stroke-width="2"
			/>
		</g>
	);
}

/** A cross where input was aimed but didn't get through. */
function FailedMark(props: { x: number; y: number }) {
	const arm = 5;
	const path = () =>
		`M${props.x - arm} ${props.y - arm}L${props.x + arm} ${props.y + arm}` +
		`M${props.x + arm} ${props.y - arm}L${props.x - arm} ${props.y + arm}`;
	return (
		<>
			<path
				d={path()}
				stroke={HALO_COLOR}
				stroke-width="6"
				stroke-linecap="round"
			/>
			<path
				d={path()}
				stroke={FAILED_COLOR}
				stroke-width="2.5"
				stroke-linecap="round"
			/>
		</>
	);
}
