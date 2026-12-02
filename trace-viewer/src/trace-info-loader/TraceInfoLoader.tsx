import {
	createComputed,
	createResource,
	type InitializedResource,
	type Accessor,
	on,
	onCleanup,
	type Resource,
} from "solid-js";
import type { TraceAction } from "../service-worker/screenshotZip";
import type { TraceSource } from "../trace-source";
import type { OtlpExport } from "../trace-data-loader";
import { loadRemoteApi } from "./traceInfoDataLoaders/apiLoader";
import type { TraceSlot } from "./traceInfoDataLoaders/pageScreenshots";
import {
	loadLocalZip,
	loadRemoteZip,
	unloadTrace,
} from "./traceInfoDataLoaders/zipLoader";

export type { TraceAction, TraceSlot };

export interface TraceInfo {
	testInfo: TestInfo;
	traceData: OtlpExport;
	screenshots: Resource<ScreenshotInfo[]>;
	/**
	 * Where the test's actions landed on its pages, for highlighting on the
	 * screenshots. Empty while loading and for traces without any.
	 */
	actions: InitializedResource<TraceAction[]>;
}

export interface TraceInfoData {
	testInfo: TestInfo;
	traceData: OtlpExport;
	loadScreenshots: () => Promise<ScreenshotInfo[]>;
	/** Comes with the screenshots; never rejects */
	loadActions: () => Promise<TraceAction[]>;
}

export interface TestInfo {
	name: string;
	describes: string[];
	file: string;
	line: number;
	status: TestStatus;
	/** OpenTelemetry trace ID for this test */
	traceId: string;
	startTimeUnixNano: string;
	endTimeUnixNano: string;
}

export type TestStatus =
	| "passed"
	| "failed"
	| "skipped"
	| "timedOut"
	| "interrupted";

export interface ScreenshotInfo {
	timestamp: number;
	url: string;
	pageId: string;
	/**
	 * The page's viewport in CSS pixels when the frame was taken, if known:
	 * what maps a place on the page onto the image
	 */
	viewportWidth?: number;
	viewportHeight?: number;
}

export interface TraceInfoLoaderResult {
	traceInfoData: Resource<TraceInfoData | undefined>;
	traceInfo: Accessor<TraceInfo | undefined>;
}

/**
 * Loads the trace a source names into a slot. The viewer has two: the primary,
 * and a comparison shown beside it, each keeping its own screenshots.
 */
export function useTraceInfoLoader(
	source: () => TraceSource | null,
	slot: TraceSlot = "primary",
): TraceInfoLoaderResult {
	const [traceInfoData] = createResource(source, async (src) => {
		if (!src) return undefined;
		return loadTraceSource(src, slot);
	});
	const readyData = () =>
		traceInfoData.state === "ready" ? traceInfoData() : undefined;
	const [screenshots, { mutate: setScreenshots }] = createResource(
		() => readyData()?.loadScreenshots,
		(loadScreenshots) => loadScreenshots(),
		{ initialValue: [] },
	);
	const [actions, { mutate: setActions }] = createResource(
		() => readyData()?.loadActions,
		(loadActions) => loadActions().catch(() => []),
		{ initialValue: [] },
	);
	// A resource keeps its value while it loads another, so without this the
	// next trace would show the last one's screenshots until its own arrive.
	createComputed(
		on(
			readyData,
			() => {
				setScreenshots([]);
				setActions([]);
			},
			{ defer: true },
		),
	);

	const traceInfo = (): TraceInfo | undefined => {
		const data = readyData();
		if (!data) return undefined;
		return {
			testInfo: data.testInfo,
			traceData: data.traceData,
			screenshots,
			actions,
		};
	};

	// Cleanup: release the slot's screenshots when component unmounts
	onCleanup(() => {
		unloadTrace(slot);
	});

	return { traceInfoData, traceInfo };
}

async function loadTraceSource(
	source: TraceSource,
	slot: TraceSlot,
): Promise<TraceInfoData> {
	switch (source.kind) {
		case "local-zip":
			if (slot !== "primary") {
				throw new Error("A local ZIP can't be a comparison");
			}
			return loadLocalZip(source.file);
		case "remote-zip":
			return loadRemoteZip(source.url, slot);
		case "remote-api":
			return loadRemoteApi(source.url, source.traceToken, slot);
	}
}
