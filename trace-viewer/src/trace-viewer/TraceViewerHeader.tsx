import {
	CircleCheck,
	CircleX,
	Minus,
	Timer,
	TriangleAlert,
} from "./components/icons";
import { type Accessor, Show } from "solid-js";
import { Dynamic } from "@solidjs/web";
import type { Span } from "../trace-data-loader/exportToSpans";
import type { TestInfo, TestStatus } from "../trace-info-loader";
import { ErrorSpansDropdown } from "./components/ErrorSpansDropdown";
import { SearchCombobox } from "./components/SearchCombobox";
import {
	SettingsMenu,
	type SettingsMenuProps,
} from "./components/SettingsMenu";
import { useSearch } from "./contexts/SearchContext";
import type { SpanSelectionPlacement } from "./spanSelection";
import type { SetViewerSetting, ViewerSettings } from "./viewerSettings";

export interface TraceViewerHeaderProps {
	testInfo: TestInfo;
	errorSpans: Span[];
	hoverTimeMs: Accessor<number | null>;
	onSpanSelect?: (spanId: string, placement: SpanSelectionPlacement) => void;
	onSpanHover?: (spanId: string | null) => void;
	settings: ViewerSettings;
	onSettingChange: SetViewerSetting;
	emptySections: SettingsMenuProps["emptySections"];
}

export function TraceViewerHeader(props: TraceViewerHeaderProps) {
	const search = useSearch();

	const duration = () => {
		const startNano = BigInt(props.testInfo.startTimeUnixNano);
		const endNano = BigInt(props.testInfo.endTimeUnixNano);
		const durationMs = Number((endNano - startNano) / BigInt(1_000_000));
		return durationMs;
	};

	// Get test start time as a Date
	const testStartTime = () => {
		const startNano = BigInt(props.testInfo.startTimeUnixNano);
		const startMs = Number(startNano / BigInt(1_000_000));
		return new Date(startMs);
	};

	// Format the absolute timestamp for hover position
	const formatAbsoluteTime = (offsetMs: number) => {
		const absoluteTime = new Date(testStartTime().getTime() + offsetMs);
		const date = absoluteTime.toLocaleDateString(undefined, {
			month: "short",
			day: "numeric",
		});
		const time = absoluteTime.toLocaleTimeString(undefined, {
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hour12: false,
		});
		const ms = absoluteTime.getMilliseconds().toString().padStart(3, "0");
		return `${date}, ${time}.${ms}`;
	};

	const handleResultSelect = (spanId: string) => {
		props.onSpanSelect?.(spanId, "start");
	};

	const handleErrorSpanSelect = (spanId: string) => {
		props.onSpanSelect?.(spanId, "end");
	};

	return (
		<header
			class="flex-shrink-0 border-b border-hairline bg-surface px-4 py-3"
			data-testid="trace-viewer-header"
		>
			<div class="flex items-center gap-4">
				<StatusPill status={props.testInfo.status} />

				{/* Test Name and Info */}
				<div class="flex-1 min-w-0">
					<div class="flex items-baseline gap-2">
						{props.testInfo.describes.length > 0 && (
							<span
								class="text-ink-muted text-sm truncate"
								data-testid="test-describes"
							>
								{props.testInfo.describes.join(" › ")}{" "}
								<span class="text-ink-muted">›</span>
							</span>
						)}
						<span
							class="font-semibold text-ink truncate"
							data-testid="test-name"
						>
							{props.testInfo.name}
						</span>
					</div>
					<div class="flex items-center gap-3 text-xs text-ink-muted">
						<span class="font-mono truncate" data-testid="test-file-location">
							{props.testInfo.file}:{props.testInfo.line}
						</span>
						<span class="text-hairline-strong">|</span>
						<span class="font-mono">{duration()}ms</span>
					</div>
				</div>

				<ErrorSpansDropdown
					spans={props.errorSpans}
					onSpanSelect={handleErrorSpanSelect}
					onSpanHover={props.onSpanHover}
				/>

				{/* Search */}
				<div class="w-80">
					<SearchCombobox
						results={search.results()}
						query={search.query()}
						onQueryChange={search.setQuery}
						onClear={search.clearSearch}
						onResultSelect={handleResultSelect}
						onResultHover={props.onSpanHover}
					/>
				</div>

				{/* Hover Time Display */}
				<div class="flex-shrink-0 text-right min-w-[140px]">
					<Show
						when={props.hoverTimeMs()}
						fallback={
							<div>
								<div class="text-sm font-mono text-hairline-strong">--</div>
								<div class="text-xs font-mono text-hairline-strong">--</div>
							</div>
						}
					>
						{(time) => (
							<div>
								<div
									class="text-sm font-mono text-ink"
									data-testid="header-time"
								>
									{Math.round(time())}ms
								</div>
								<div class="text-xs font-mono text-ink-muted">
									{formatAbsoluteTime(time())}
								</div>
							</div>
						)}
					</Show>
				</div>

				<SettingsMenu
					settings={props.settings}
					onSettingChange={props.onSettingChange}
					emptySections={props.emptySections}
				/>
			</div>
		</header>
	);
}

const STATUS_PILLS: Record<
	TestStatus,
	{ class: string; icon: typeof CircleX }
> = {
	passed: {
		class: "bg-surface-success text-ink-success-strong",
		icon: CircleCheck,
	},
	failed: { class: "bg-surface-danger text-ink-danger-strong", icon: CircleX },
	timedOut: { class: "bg-surface-danger text-ink-danger-strong", icon: Timer },
	interrupted: {
		class: "bg-surface-warning text-ink-warning-strong",
		icon: TriangleAlert,
	},
	skipped: { class: "bg-surface-strong text-ink-secondary", icon: Minus },
};

function StatusPill(props: { status: TestStatus }) {
	return (
		<span
			class={`inline-flex flex-shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-sm font-medium whitespace-nowrap ${STATUS_PILLS[props.status].class}`}
			data-testid="test-status"
		>
			<Dynamic
				component={STATUS_PILLS[props.status].icon}
				size={14}
				aria-hidden="true"
			/>
			{props.status}
		</span>
	);
}
