import type { JSX } from "@solidjs/web";
import {
	createMemo,
	createSignal,
	For,
	onCleanup,
	onSettled,
	Show,
} from "solid-js";
import { createListCollection } from "../../headless/collection";
import {
	Combobox,
	type HighlightChangeDetails,
	type InputValueChangeDetails,
	type OpenChangeDetails,
	type SelectionDetails,
} from "../../headless/combobox";
import { Portal } from "../../headless/portal";
import { Search, X } from "./icons";
import type { SearchMatch } from "../../search";

export interface SearchComboboxProps {
	results: SearchMatch[];
	query: string;
	onQueryChange: (value: string) => void;
	onClear: () => void;
	onResultSelect: (spanId: string) => void;
	onResultHover?: (spanId: string | null) => void;
	placeholder?: string;
}

const MAX_RESULTS = 50;

/**
 * Highlights the matched text in a string based on ranges from uFuzzy.
 */
function highlightMatches(
	text: string,
	ranges: [number, number][],
): JSX.Element {
	if (ranges.length === 0) {
		return <span>{text}</span>;
	}

	const parts: JSX.Element[] = [];
	let lastIndex = 0;

	for (const [start, end] of ranges) {
		// Add non-highlighted text before this range
		if (start > lastIndex) {
			parts.push(<span>{text.slice(lastIndex, start)}</span>);
		}

		// Add highlighted text
		parts.push(
			<span class="bg-brand-yellow/40 font-semibold">
				{text.slice(start, end + 1)}
			</span>,
		);

		lastIndex = end + 1;
	}

	// Add remaining text
	if (lastIndex < text.length) {
		parts.push(<span>{text.slice(lastIndex)}</span>);
	}

	return <>{parts}</>;
}

/**
 * Formats a key-value pair for display.
 * Special handling for built-in fields like kind, name, title, serviceName.
 */
function formatKeyValue(key: string, value: string): string {
	const specialFields = new Set(["kind", "name", "title", "serviceName"]);
	return specialFields.has(key) ? value : `${key}: ${value}`;
}

export function SearchCombobox(props: SearchComboboxProps) {
	// Typed text shows at once and searches after a pause; a query changed
	// from outside (cleared, say) replaces it.
	const [localValue, setLocalValue] = createSignal(() => props.query);
	// Open while there is text (to show results or "No results found"), but
	// it can be closed by hand.
	const [isOpen, setIsOpen] = createSignal(() => localValue().length > 0);
	const [isFocused, setIsFocused] = createSignal(false);
	let debounceTimeout: number | undefined;
	let inputRef: HTMLInputElement | undefined;

	// The first results, as combobox items
	const collection = createMemo(() =>
		createListCollection<SearchMatch>({
			items: props.results.slice(0, MAX_RESULTS),
			itemToString: (item) => formatKeyValue(item.key, item.value),
			itemToValue: (item) => `${item.spanId}-${item.key}`,
		}),
	);

	const handleInputChange = (details: InputValueChangeDetails) => {
		if (details.reason === "input-change") {
			setLocalValue(details.inputValue);

			if (debounceTimeout) clearTimeout(debounceTimeout);
			debounceTimeout = window.setTimeout(() => {
				props.onQueryChange(details.inputValue);
			}, 200);
		}
	};

	const handleOpenChange = (details: OpenChangeDetails) => {
		// Clicking back into a search that has text shows its results again.
		if (details.open) {
			if (localValue().length > 0) setIsOpen(true);
			return;
		}
		// Allow closing (escape key, click outside, etc.) and clear hover.
		setIsOpen(false);
		props.onResultHover?.(null);
	};

	// onSelect fires for every pick, including the same result again after
	// the selection moved elsewhere; onValueChange would skip that.
	const handleSelect = (details: SelectionDetails) => {
		const selectedItem = details.itemValue
			? collection().find(details.itemValue)
			: null;
		if (selectedItem) {
			props.onResultSelect(selectedItem.spanId);
			// Close dropdown and clear hover on selection
			setIsOpen(false);
			props.onResultHover?.(null);
			// Hand the keyboard back so arrow keys move on from the result. The
			// combobox refocuses the input a frame after closing, so blur after.
			requestAnimationFrame(() =>
				requestAnimationFrame(() => inputRef?.blur()),
			);
		}
	};

	const handleHighlightChange = (
		details: HighlightChangeDetails<SearchMatch>,
	) => {
		props.onResultHover?.(details.highlightedItem?.spanId ?? null);
	};

	const handleClear = () => {
		setLocalValue("");
		setIsOpen(false);
		if (debounceTimeout) clearTimeout(debounceTimeout);
		props.onClear();
		props.onResultHover?.(null);
	};

	// Global keyboard shortcut for "/" to focus search
	onSettled(() => {
		const handleKeyDown = (e: KeyboardEvent) => {
			// Only trigger if "/" is pressed and we're not already in an input/textarea
			if (
				e.key === "/" &&
				!isFocused() &&
				!(e.target instanceof HTMLInputElement) &&
				!(e.target instanceof HTMLTextAreaElement)
			) {
				e.preventDefault();
				inputRef?.focus();
			}
		};

		document.addEventListener("keydown", handleKeyDown);
		return () => document.removeEventListener("keydown", handleKeyDown);
	});

	onCleanup(() => {
		if (debounceTimeout) clearTimeout(debounceTimeout);
	});

	return (
		<Combobox.Root
			collection={collection()}
			inputValue={localValue()}
			onInputValueChange={handleInputChange}
			onOpenChange={handleOpenChange}
			onSelect={handleSelect}
			openOnClick={true}
			onHighlightChange={handleHighlightChange}
			open={isOpen()}
			allowCustomValue={true}
			selectionBehavior="preserve"
			multiple={false}
		>
			<Combobox.Control class="relative flex items-center">
				<div class="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none">
					<Search size={16} class="text-ink-muted" />
				</div>

				<Combobox.Input
					ref={inputRef}
					onFocus={() => setIsFocused(true)}
					onBlur={() => setIsFocused(false)}
					class="w-full pl-9 pr-8 py-1.5 text-sm border border-hairline-strong rounded-md 
                 bg-surface-subtle focus:bg-surface
                 focus:ring-4 focus:ring-focus/10 focus:outline-1 focus:-outline-offset-1 focus:outline-focus/50"
					placeholder={props.placeholder || "Search spans..."}
				/>

				{/* Keyboard shortcut hint */}
				<Show when={!isFocused() && !localValue()}>
					<div class="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none">
						<kbd class="px-1.5 py-0.5 text-xs font-mono text-ink-muted bg-surface-strong border border-hairline-strong rounded-sm">
							/
						</kbd>
					</div>
				</Show>

				<Show when={localValue()}>
					<button
						type="button"
						onClick={handleClear}
						class="absolute right-2 top-1/2 -translate-y-1/2 p-1 hover:bg-surface-strong rounded"
						aria-label="Clear search"
						title="Clear search"
					>
						<X size={14} class="text-ink-muted" />
					</button>
				</Show>
			</Combobox.Control>

			<Portal>
				<Combobox.Positioner>
					<Combobox.Content class="mt-1 bg-surface border border-hairline-strong rounded-lg shadow-lg z-50 outline-none">
						<Combobox.List class="max-h-96 overflow-y-auto">
							<Show
								when={collection().items.length > 0}
								fallback={
									<Show when={localValue()}>
										<div class="px-4 py-3 text-sm text-ink-muted">
											No results found
										</div>
									</Show>
								}
							>
								<For each={collection().items}>
									{(item) => (
										<Combobox.Item
											item={item}
											class="w-full text-left px-4 py-2 border-b border-hairline-subtle last:border-b-0
                           data-highlighted:bg-surface-strong cursor-pointer"
										>
											<Combobox.ItemText class="text-sm font-mono">
												{highlightMatches(
													formatKeyValue(item.key, item.value),
													item.ranges,
												)}
											</Combobox.ItemText>
											<div class="text-xs text-ink-muted mt-0.5 truncate">
												{item.spanTitle}
											</div>
										</Combobox.Item>
									)}
								</For>

								<Show when={props.results.length > MAX_RESULTS}>
									<div class="px-4 py-2 text-xs text-ink-muted bg-surface-subtle border-t border-hairline">
										Showing {MAX_RESULTS} of {props.results.length} results
									</div>
								</Show>
							</Show>
						</Combobox.List>
					</Combobox.Content>
				</Combobox.Positioner>
			</Portal>
		</Combobox.Root>
	);
}
