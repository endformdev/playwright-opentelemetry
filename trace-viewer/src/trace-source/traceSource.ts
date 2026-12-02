import { type Accessor, createSignal } from "solid-js";
import {
	COMPARE_LABEL_QUERY_PARAM_NAME,
	DEFAULT_COMPARISON_LABEL,
	parseComparisonLabel,
} from "../trace-viewer/viewerComparison";
import {
	parseViewerHighlights,
	VIEWER_HIGHLIGHT_QUERY_PARAM_NAME,
	type ViewerHighlight,
} from "../trace-viewer/viewerHighlight";

/**
 * Where the trace on show came from: the viewer's URL, its load form, or a
 * message from the page embedding it (see TRACE_LOAD_MESSAGE_TYPE)
 */
export type TraceLoadOrigin = "url" | "ui" | "message";

export interface TraceLoadRequest {
	source: TraceSource;
	origin: TraceLoadOrigin;
	/**
	 * A second trace to show beside the first, named by `compareSource` and
	 * `compareToken` in the URL; null without one
	 */
	comparison: TraceSource | null;
	/** The caption over the comparison */
	comparisonLabel: string;
	/** The moments of this trace to point out, from `highlight` in the URL */
	highlights: ViewerHighlight[];
}

/**
 * `data.type` of the message an embedding page posts to the viewer to show
 * another trace, with `data.search` holding that trace's query parameters
 */
const TRACE_LOAD_MESSAGE_TYPE = "trace-viewer:load";

export type TraceLoadRequestSetter = (
	source: TraceSource | null,
	origin?: TraceLoadOrigin,
) => void;

export type TraceSource =
	| LocalZipTraceSource
	| RemoteZipTraceSource
	| RemoteApiTraceSource;

interface LocalZipTraceSource {
	kind: "local-zip";
	file: File;
}

interface RemoteZipTraceSource {
	kind: "remote-zip";
	url: string;
}

interface RemoteApiTraceSource {
	kind: "remote-api";
	url: string;
	traceToken: string | null;
}

const TRACE_SOURCE_QUERY_PARAM_NAME = "traceSource";
const TRACE_TOKEN_QUERY_PARAM_NAME = "traceToken";
const COMPARE_SOURCE_QUERY_PARAM_NAME = "compareSource";
const COMPARE_TOKEN_QUERY_PARAM_NAME = "compareToken";
/**
 * The query parameters that say which trace is on show and what to point out
 * in it, as opposed to how the viewer looks, such as `view` and `action`
 */
const TRACE_QUERY_PARAM_NAMES = [
	TRACE_SOURCE_QUERY_PARAM_NAME,
	TRACE_TOKEN_QUERY_PARAM_NAME,
	COMPARE_SOURCE_QUERY_PARAM_NAME,
	COMPARE_TOKEN_QUERY_PARAM_NAME,
	COMPARE_LABEL_QUERY_PARAM_NAME,
	VIEWER_HIGHLIGHT_QUERY_PARAM_NAME,
];
const URL_PARSE_BASE = "http://trace-viewer.local";

export function createTraceLoadRequestSignal(): [
	Accessor<TraceLoadRequest | null>,
	TraceLoadRequestSetter,
] {
	const initialRequest = requestFromParams(currentParams(), "url");
	const [request, setRequestInternal] = createSignal<TraceLoadRequest | null>(
		initialRequest,
	);
	if (initialRequest) writeToQueryParam(initialRequest, "replace");

	// Loading another trace drops the comparison and the highlights: they were
	// chosen for the last one.
	const setRequest: TraceLoadRequestSetter = (source, origin = "ui") => {
		const nextRequest = source
			? {
					source,
					origin,
					comparison: null,
					comparisonLabel: DEFAULT_COMPARISON_LABEL,
					highlights: [],
				}
			: null;
		setRequestInternal(nextRequest);
		const params = currentParams();
		params.delete(COMPARE_LABEL_QUERY_PARAM_NAME);
		params.delete(VIEWER_HIGHLIGHT_QUERY_PARAM_NAME);
		writeToQueryParam(nextRequest, "push", params);
	};

	if (typeof window !== "undefined") {
		// Handle browser back/forward navigation
		window.addEventListener("popstate", () => {
			// Update signal from URL without pushing to history
			const nextRequest = requestFromParams(currentParams(), "url");
			setRequestInternal(nextRequest);
			if (nextRequest) writeToQueryParam(nextRequest, "replace");
		});

		// The embedding page shows another trace in the same viewer, without
		// loading the viewer again. The message replaces the URL's trace
		// parameters, so the URL always says what is on show. Its history entry
		// is replaced rather than added to: in an iframe, a new one would be the
		// embedding page's too, and its back button would step through traces.
		window.addEventListener("message", (event: MessageEvent) => {
			if (window.parent === window || event.source !== window.parent) return;
			const search = traceLoadMessageSearch(event.data);
			if (search === null) return;

			const params = withTraceParams(
				currentParams(),
				new URLSearchParams(search),
			);
			const nextRequest = requestFromParams(params, "message");
			if (!nextRequest) return;
			setRequestInternal(nextRequest);
			writeToQueryParam(nextRequest, "replace", params);
		});
	}

	return [request, setRequest];
}

function currentParams(): URLSearchParams {
	return new URLSearchParams(window.location.search);
}

function requestFromParams(
	params: URLSearchParams,
	origin: TraceLoadOrigin,
): TraceLoadRequest | null {
	const source = parseTraceSourceInput(
		params.get(TRACE_SOURCE_QUERY_PARAM_NAME),
		params.get(TRACE_TOKEN_QUERY_PARAM_NAME),
	);
	if (!source) return null;
	// Each source has its own token: the two can be on different origins.
	const comparison = parseTraceSourceInput(
		params.get(COMPARE_SOURCE_QUERY_PARAM_NAME),
		params.get(COMPARE_TOKEN_QUERY_PARAM_NAME),
	);
	return {
		source,
		origin,
		comparison,
		comparisonLabel: parseComparisonLabel(params),
		highlights: parseViewerHighlights(params),
	};
}

export function readTraceTokenQueryParam(): string | null {
	if (typeof window === "undefined") return null;
	const params = new URLSearchParams(window.location.search);
	return params.get(TRACE_TOKEN_QUERY_PARAM_NAME);
}

function writeToQueryParam(
	request: TraceLoadRequest | null,
	historyMode: "push" | "replace",
	params: URLSearchParams = currentParams(),
): void {
	writeSourceParams(
		params,
		request?.source ?? null,
		TRACE_SOURCE_QUERY_PARAM_NAME,
		TRACE_TOKEN_QUERY_PARAM_NAME,
	);
	writeSourceParams(
		params,
		request?.comparison ?? null,
		COMPARE_SOURCE_QUERY_PARAM_NAME,
		COMPARE_TOKEN_QUERY_PARAM_NAME,
	);

	const url = new URL(window.location.href);
	url.search = params.toString();

	if (historyMode === "replace") {
		window.history.replaceState(null, "", url.toString());
	} else {
		window.history.pushState(null, "", url.toString());
	}
}

function writeSourceParams(
	params: URLSearchParams,
	source: TraceSource | null,
	sourceParamName: string,
	tokenParamName: string,
): void {
	if (source && source.kind !== "local-zip") {
		params.set(sourceParamName, serializeTraceSource(source));
	} else {
		params.delete(sourceParamName);
	}

	if (source?.kind === "remote-api" && source.traceToken) {
		params.set(tokenParamName, source.traceToken);
	} else {
		params.delete(tokenParamName);
	}
}

export function parseTraceSourceInput(
	traceSource: string | null,
	fallbackTraceToken: string | null,
): TraceSource | null {
	if (!traceSource || traceSource.trim() === "") {
		return null;
	}

	const trimmedTraceSource = traceSource.trim();

	if (
		trimmedTraceSource === "local-zip" ||
		trimmedTraceSource.startsWith("local-zip:")
	) {
		return null;
	}

	const normalized = normalizeTraceSourceUrl(
		trimmedTraceSource,
		fallbackTraceToken,
	);

	if (isZipUrl(normalized.url)) {
		return { kind: "remote-zip", url: normalized.url };
	}

	return {
		kind: "remote-api",
		url: normalized.url,
		traceToken: normalized.traceToken,
	};
}

function normalizeTraceSourceUrl(
	value: string,
	topLevelTraceToken: string | null,
): { url: string; traceToken: string | null } {
	const trimmedTopLevelTraceToken = topLevelTraceToken?.trim();

	try {
		const parsedUrl = new URL(value, URL_PARSE_BASE);
		const embeddedTraceToken = parsedUrl.searchParams
			.get(TRACE_TOKEN_QUERY_PARAM_NAME)
			?.trim();

		return {
			url: withoutQueryOrHash(value),
			traceToken: embeddedTraceToken || trimmedTopLevelTraceToken || null,
		};
	} catch {
		return {
			url: withoutQueryOrHash(value),
			traceToken: trimmedTopLevelTraceToken || null,
		};
	}
}

function isZipUrl(value: string): boolean {
	return value.toLowerCase().endsWith(".zip");
}

function withoutQueryOrHash(value: string): string {
	return value.split(/[?#]/, 1)[0];
}

function serializeTraceSource(source: TraceSource): string {
	switch (source.kind) {
		case "local-zip":
			throw new Error("Local ZIP trace sources cannot be serialized");
		case "remote-zip":
			return source.url;
		case "remote-api":
			return source.url;
	}
}

/** The query parameters a load message carries, or null if it isn't one. */
function traceLoadMessageSearch(data: unknown): string | null {
	if (typeof data !== "object" || data === null) return null;
	const message = data as { type?: unknown; search?: unknown };
	if (message.type !== TRACE_LOAD_MESSAGE_TYPE) return null;
	return typeof message.search === "string" ? message.search : null;
}

/**
 * The viewer's parameters with another trace's in place of its own. Anything
 * else the message holds, such as `view`, is left out: how the viewer looks
 * is set once, by the URL it was opened with.
 */
function withTraceParams(
	params: URLSearchParams,
	traceParams: URLSearchParams,
): URLSearchParams {
	const next = new URLSearchParams(params);
	for (const name of TRACE_QUERY_PARAM_NAMES) next.delete(name);
	for (const [name, value] of traceParams) {
		if (TRACE_QUERY_PARAM_NAMES.includes(name)) next.append(name, value);
	}
	return next;
}
