import {
	type Accessor,
	createEffect,
	createMemo,
	createSignal,
	onCleanup,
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
	/** Empty while they load or if loading failed (see screenshotsError) */
	screenshots: Accessor<ScreenshotInfo[]>;
	screenshotsLoading: Accessor<boolean>;
	/** Error from loading screenshots, if that failed */
	screenshotsError?: Accessor<unknown>;
	/**
	 * Where the test's actions landed on its pages, for highlighting on the
	 * screenshots. Empty while loading and for traces without any.
	 */
	actions: Accessor<TraceAction[]>;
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

export type TraceLoadState =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "ready"; data: TraceInfoData }
	| { status: "failed"; error: unknown };

export interface TraceInfoLoaderResult {
	state: Accessor<TraceLoadState>;
	/** The loaded trace, with its screenshots and actions following on */
	traceInfo: Accessor<TraceInfo | undefined>;
}

type Loaded<T> =
	| { status: "loading" }
	| { status: "ready"; value: T }
	| { status: "failed"; error: unknown };

/**
 * Loads the trace a source names into a slot. The viewer has two: the primary,
 * and a comparison shown beside it, each keeping its own screenshots.
 *
 * Nothing here suspends: the state says what is loading, so the viewer shows
 * the trace while its screenshots are still on their way.
 */
export function useTraceInfoLoader(
	source: () => TraceSource | null,
	slot: TraceSlot = "primary",
): TraceInfoLoaderResult {
	// Each new source starts out loading; the load's outcome is written over it.
	const [state, setState] = createSignal<TraceLoadState>((): TraceLoadState =>
		source() ? { status: "loading" } : { status: "idle" },
	);
	createEffect(source, (src) => {
		if (!src) return;
		let current = true;
		loadTraceSource(src, slot).then(
			(data) => {
				if (current) setState({ status: "ready", data });
			},
			(error: unknown) => {
				if (current) setState({ status: "failed", error });
			},
		);
		return () => {
			current = false;
		};
	});

	const readyData = createMemo(() => {
		const current = state();
		return current.status === "ready" ? current.data : undefined;
	});

	// The screenshots and actions start empty for each trace, so the next one
	// never shows the last one's until its own arrive.
	const [screenshots, setScreenshots] = createSignal<Loaded<ScreenshotInfo[]>>(
		(): Loaded<ScreenshotInfo[]> => {
			readyData();
			return { status: "loading" };
		},
	);
	const [actions, setActions] = createSignal<TraceAction[]>(() => {
		readyData();
		return [];
	});
	createEffect(readyData, (data) => {
		if (!data) return;
		let current = true;
		data.loadScreenshots().then(
			(value) => {
				if (current) setScreenshots({ status: "ready", value });
			},
			(error: unknown) => {
				if (current) setScreenshots({ status: "failed", error });
			},
		);
		data.loadActions().then(
			(value) => {
				// A service worker from before actions existed can still be the
				// one answering, and leaves them out.
				if (current) setActions(value ?? []);
			},
			() => {},
		);
		return () => {
			current = false;
		};
	});

	const loadedScreenshots = (): ScreenshotInfo[] => {
		const current = screenshots();
		return current.status === "ready" ? current.value : [];
	};
	const screenshotsLoading = () => screenshots().status === "loading";
	const screenshotsError = () => {
		const current = screenshots();
		return current.status === "failed" ? current.error : undefined;
	};

	const traceInfo = createMemo((): TraceInfo | undefined => {
		const data = readyData();
		if (!data) return undefined;
		return {
			testInfo: data.testInfo,
			traceData: data.traceData,
			screenshots: loadedScreenshots,
			screenshotsLoading,
			screenshotsError,
			actions,
		};
	});

	// Release the slot's screenshots when the viewer goes
	onCleanup(() => {
		unloadTrace(slot);
	});

	return { state, traceInfo };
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
