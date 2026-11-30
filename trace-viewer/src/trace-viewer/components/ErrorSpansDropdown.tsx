import {
	Menu,
	type MenuHighlightChangeDetails,
	type MenuOpenChangeDetails,
} from "@ark-ui/solid/menu";
import { CircleAlert } from "lucide-solid";
import { For, Show } from "solid-js";
import { Portal } from "solid-js/web";
import type { Span } from "../../trace-data-loader/exportToSpans";
import { formatStepTitle } from "../../trace-data-loader/stepTitle";
import { formatDuration } from "../formatters";

export interface ErrorSpansDropdownProps {
	spans: Span[];
	onSpanSelect: (spanId: string) => void;
	onSpanHover?: (spanId: string | null) => void;
}

export function ErrorSpansDropdown(props: ErrorSpansDropdownProps) {
	const errorCount = () => props.spans.length;

	const handleOpenChange = (details: MenuOpenChangeDetails) => {
		if (!details.open) props.onSpanHover?.(null);
	};

	const handleHighlightChange = (details: MenuHighlightChangeDetails) => {
		props.onSpanHover?.(details.highlightedValue);
	};

	const handleItemSelect = (span: Span) => () => {
		props.onSpanSelect(span.id);
		props.onSpanHover?.(null);
	};

	return (
		<Menu.Root
			onOpenChange={handleOpenChange}
			onHighlightChange={handleHighlightChange}
			positioning={{ placement: "bottom-end", gutter: 4, overflowPadding: 8 }}
			loopFocus={true}
		>
			<Menu.Trigger
				type="button"
				class="inline-flex h-8 min-w-8 items-center justify-center gap-1.5 rounded-full border px-2.5 text-sm font-semibold leading-none transition-colors"
				classList={{
					"border-hairline-danger bg-surface-danger text-ink-danger-strong hover:bg-surface-danger-strong":
						errorCount() > 0,
					"border-hairline bg-surface-subtle text-hairline-strong":
						errorCount() === 0,
				}}
				disabled={errorCount() === 0}
				aria-label={`${errorCount()} error spans`}
				data-testid="error-spans-button"
				title={errorCount() > 0 ? "Show error spans" : "No error spans"}
			>
				<CircleAlert size={15} strokeWidth={2.4} aria-hidden="true" />
				<Show when={errorCount() > 0}>
					<span
						class="text-xs leading-none tabular-nums"
						data-testid="error-spans-count"
					>
						{errorCount()}
					</span>
				</Show>
			</Menu.Trigger>

			<Portal>
				<Menu.Positioner>
					<Menu.Content
						class="mt-1 max-h-96 w-[min(24rem,calc(100vw-1rem))] overflow-y-auto rounded-lg border border-hairline-danger bg-surface shadow-lg outline-none z-50"
						data-testid="error-spans-dropdown"
					>
						<Menu.ItemGroup id="error-spans">
							<Menu.ItemGroupLabel class="border-b border-hairline-danger bg-surface-danger eyebrow px-4 py-2 text-ink-danger-strong">
								Error Spans ({errorCount()})
							</Menu.ItemGroupLabel>
							<For each={props.spans}>
								{(span) => (
									<Menu.Item
										value={span.id}
										valueText={formatStepTitle(span)}
										class="block w-full cursor-pointer border-b border-hairline-subtle px-4 py-3 text-left last:border-b-0 data-[highlighted]:bg-surface-danger"
										data-testid="error-spans-item"
										onSelect={handleItemSelect(span)}
									>
										<div class="flex items-baseline gap-2">
											<span class="min-w-0 flex-1 truncate font-mono text-sm font-semibold text-ink">
												{formatStepTitle(span)}
											</span>
											<span class="shrink-0 font-mono text-xs text-ink-muted">
												{formatDuration(span.startOffsetMs)}
											</span>
										</div>
										<Show when={span.status?.message}>
											{(message) => (
												<div
													class="mt-1 max-h-16 overflow-hidden whitespace-pre-wrap text-xs text-ink-danger-strong"
													data-testid="error-spans-item-message"
												>
													{message()}
												</div>
											)}
										</Show>
										<div class="mt-1 flex items-center gap-2 text-xs text-ink-muted">
											<span>{span.serviceName}</span>
											<Show when={formatLocation(span)}>
												{(location) => (
													<>
														<span class="text-hairline-strong">|</span>
														<span class="truncate font-mono">{location()}</span>
													</>
												)}
											</Show>
										</div>
									</Menu.Item>
								)}
							</For>
						</Menu.ItemGroup>
					</Menu.Content>
				</Menu.Positioner>
			</Portal>
		</Menu.Root>
	);
}

function formatLocation(span: Span): string | null {
	const file = span.attributes["code.file.path"];
	const line = span.attributes["code.line.number"];
	if (typeof file !== "string") return null;
	return typeof line === "number" ? `${file}:${line}` : file;
}
