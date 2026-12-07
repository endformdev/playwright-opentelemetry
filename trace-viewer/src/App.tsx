import { createEffect, createMemo, Errored, Match, Switch } from "solid-js";
import { TraceAccessDenied } from "./TraceAccessDenied";
import {
	TraceLoadInterface,
	type TraceLoadInterfaceStatus,
} from "./TraceLoadInterface";
import { captureException } from "./errorReporting";
import { TraceAccessError, useTraceInfoLoader } from "./trace-info-loader";
import { createTraceLoadRequestSignal, type TraceSource } from "./trace-source";
import { TraceViewer, TraceViewerSkeleton } from "./trace-viewer";
import { readViewerActionFromQueryParams } from "./trace-viewer/viewerAction";
import type { ViewerComparison } from "./trace-viewer/viewerComparison";
import { readViewerPanelsFromQueryParams } from "./trace-viewer/viewerPanels";

export default function App() {
	const [loadRequest, setLoadRequest] = createTraceLoadRequestSignal();
	const viewerPanels = readViewerPanelsFromQueryParams();
	const viewerAction = readViewerActionFromQueryParams();
	const { state: loadState, traceInfo } = useTraceInfoLoader(
		() => loadRequest()?.source ?? null,
	);
	const loadedTraceInfo = () => (loadRequest() ? traceInfo() : undefined);

	// The comparison loads once the trace has, so that the trace shows first and
	// loading it can't unload the comparison. Its failures are its own: the
	// trace shows as usual, with a notice where the comparison would be.
	const comparisonSource = () => {
		const comparison = loadRequest()?.comparison;
		return comparison && loadState().status === "ready"
			? comparison.source
			: null;
	};
	const comparisonLoader = useTraceInfoLoader(comparisonSource, "comparison");

	const primaryLoadFailure = createMemo(
		() => {
			const state = loadState();
			if (state.status !== "failed") return null;
			return {
				error: state.error,
				sourceKind: loadRequest()?.source.kind ?? "unknown",
			};
		},
		{
			equals: (prev, next) =>
				prev === next ||
				(prev !== null && next !== null && prev.error === next.error),
		},
	);
	createEffect(primaryLoadFailure, (failure) => {
		if (!failure) return;
		captureException(failure.error, {
			error_source: "trace_load",
			trace_slot: "primary",
			trace_source_kind: failure.sourceKind,
		});
	});

	const comparisonLoadFailure = createMemo(
		() => {
			const state = comparisonLoader.state();
			if (state.status !== "failed") return null;
			return {
				error: state.error,
				sourceKind: loadRequest()?.comparison?.source.kind ?? "unknown",
			};
		},
		{
			equals: (prev, next) =>
				prev === next ||
				(prev !== null && next !== null && prev.error === next.error),
		},
	);
	createEffect(comparisonLoadFailure, (failure) => {
		if (!failure) return;
		captureException(failure.error, {
			error_source: "trace_load",
			trace_slot: "comparison",
			trace_source_kind: failure.sourceKind,
		});
	});

	const comparison = (): ViewerComparison | null => {
		const requested = loadRequest()?.comparison;
		if (!requested || !comparisonSource()) return null;
		const { label } = requested;
		if (comparisonLoader.state().status === "failed") {
			return { status: "failed", label };
		}
		const info = comparisonLoader.traceInfo();
		if (info?.screenshotsError?.() !== undefined) {
			return { status: "failed", label };
		}
		return info
			? { status: "ready", label, traceInfo: info }
			: { status: "loading", label };
	};
	// A trace the URL or the embedding page names loads in the viewer's own
	// layout. One chosen in the load form loads in the form.
	const skeletonLoadingSource = () => {
		const request = loadRequest();
		if (
			!request ||
			request.origin === "ui" ||
			loadState().status !== "loading"
		) {
			return undefined;
		}
		return request.source;
	};
	const accessFailure = () => {
		const state = loadState();
		return loadRequest() &&
			state.status === "failed" &&
			state.error instanceof TraceAccessError
			? state.error.failure
			: undefined;
	};
	const traceLoadInterfaceStatus = (): TraceLoadInterfaceStatus => {
		const request = loadRequest();
		if (!request) return { kind: "idle" };

		const state = loadState();
		if (request.origin === "ui" && state.status === "loading") {
			return {
				kind: "loading",
				message: loadingMessage(request.source),
			};
		}

		if (state.status === "failed") {
			return { kind: "error", message: String(state.error) };
		}

		return { kind: "idle" };
	};
	const initialApiUrl = () => traceSourceUrl(loadRequest()?.source);

	return (
		<Errored
			fallback={(error, reset) => {
				createEffect(error, (caught) => {
					captureException(caught, { error_source: "render_boundary" });
				});
				return (
					<div>
						<h1>Error</h1>
						<p>{errorText(error())}</p>
						<button type="button" onClick={reset}>
							Try Again
						</button>
					</div>
				);
			}}
		>
			<div class="flex h-screen w-screen bg-surface text-ink">
				<Switch
					fallback={
						<TraceLoadInterface
							initialApiUrl={initialApiUrl()}
							status={traceLoadInterfaceStatus()}
							onLoadSource={(source) => setLoadRequest(source, "ui")}
						/>
					}
				>
					<Match when={loadedTraceInfo()}>
						{(info) => (
							<TraceViewer
								traceInfo={info()}
								panels={viewerPanels}
								action={viewerAction}
								highlights={loadRequest()?.highlights ?? []}
								comparison={comparison()}
							/>
						)}
					</Match>
					<Match when={skeletonLoadingSource()}>
						{(source) => (
							<TraceViewerSkeleton
								panels={viewerPanels}
								hasAction={viewerAction !== null}
								message={`Loading trace. ${loadingMessage(source())}`}
								comparisonLabel={loadRequest()?.comparison?.label ?? null}
							/>
						)}
					</Match>
					<Match when={accessFailure()}>
						{(failure) => (
							<TraceAccessDenied
								failure={failure()}
								onLoadAnother={() => setLoadRequest(null)}
							/>
						)}
					</Match>
				</Switch>
			</div>
		</Errored>
	);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function loadingMessage(source: TraceSource): string {
	switch (source.kind) {
		case "local-zip":
			return "Extracting ZIP file...";
		case "remote-zip":
			return "Downloading and extracting ZIP...";
		case "remote-api":
			return "Fetching trace data...";
	}
}

function traceSourceUrl(source: TraceSource | undefined): string | undefined {
	if (!source) return undefined;
	switch (source.kind) {
		case "remote-api":
		case "remote-zip":
			return source.url;
		case "local-zip":
			return undefined;
	}
}
