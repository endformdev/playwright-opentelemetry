import { type Accessor, createMemo } from "solid-js";
import type { TraceInfo } from "../trace-info-loader";
import { categorizeSpans } from "./categorizeSpans";
import type { Span } from "./exportToSpans";
import { otlpExportToSpans } from "./exportToSpans";

export type LoadStatus = "idle" | "loaded";

export interface TraceDataLoaderResult {
	status: Accessor<LoadStatus>;
	steps: Accessor<Span[]>;
	browserSpans: Accessor<Span[]>;
	externalSpans: Accessor<Span[]>;
	totalDurationMs: Accessor<number>;
}

interface TraceData {
	steps: Span[];
	browserSpans: Span[];
	externalSpans: Span[];
	totalDurationMs: number;
}

const EMPTY: Span[] = [];

/**
 * The trace's spans, sorted into steps, browser spans and external spans. A
 * trace that can't be read throws to the nearest error boundary.
 */
export function useTraceDataLoader(
	traceInfo: Accessor<TraceInfo | undefined>,
): TraceDataLoaderResult {
	const data = createMemo((): TraceData | undefined => {
		const info = traceInfo();
		if (!info) return undefined;

		const testStartTimeMs = nanoToMs(info.testInfo.startTimeUnixNano);
		const spans = otlpExportToSpans(info.traceData, testStartTimeMs);
		return {
			...categorizeSpans(spans),
			totalDurationMs: calculateDuration(info),
		};
	});

	return {
		status: () => (data() ? "loaded" : "idle"),
		steps: () => data()?.steps ?? EMPTY,
		browserSpans: () => data()?.browserSpans ?? EMPTY,
		externalSpans: () => data()?.externalSpans ?? EMPTY,
		totalDurationMs: () => data()?.totalDurationMs ?? 0,
	};
}

function nanoToMs(nanoStr: string): number {
	const nanos = BigInt(nanoStr);
	return Number(nanos / BigInt(1_000_000));
}

/**
 * Calculates test duration from TestInfo timestamps.
 */
function calculateDuration(traceInfo: TraceInfo): number {
	const startMs = nanoToMs(traceInfo.testInfo.startTimeUnixNano);
	const endMs = nanoToMs(traceInfo.testInfo.endTimeUnixNano);
	return endMs - startMs;
}
