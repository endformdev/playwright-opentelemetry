import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TraceSource } from "../trace-source";
import {
	type ScreenshotInfo,
	type TraceInfoData,
	useTraceInfoLoader,
} from "./TraceInfoLoader";

const loaders = vi.hoisted(() => ({
	loadRemoteApi: vi.fn(),
	loadLocalZip: vi.fn(),
	loadRemoteZip: vi.fn(),
	unloadTrace: vi.fn(),
}));

vi.mock("./traceInfoDataLoaders/apiLoader", () => ({
	loadRemoteApi: loaders.loadRemoteApi,
}));

vi.mock("./traceInfoDataLoaders/zipLoader", () => ({
	loadLocalZip: loaders.loadLocalZip,
	loadRemoteZip: loaders.loadRemoteZip,
	unloadTrace: loaders.unloadTrace,
}));

function makeTraceInfoData(
	overrides: Partial<TraceInfoData> = {},
): TraceInfoData {
	return {
		testInfo: {
			name: "example test",
			describes: [],
			file: "example.spec.ts",
			line: 1,
			status: "passed",
			traceId: "7709187832dca84f02f413a312421586",
			startTimeUnixNano: "1000000000",
			endTimeUnixNano: "2000000000",
		},
		traceData: { resourceSpans: [] },
		loadScreenshots: async () => [],
		loadActions: async () => [],
		...overrides,
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

async function settlePromises() {
	for (let i = 0; i < 6; i++) {
		await Promise.resolve();
		flush();
	}
}

describe("useTraceInfoLoader", () => {
	afterEach(() => {
		vi.clearAllMocks();
	});

	it("exposes screenshot failures through screenshotsError without throwing from screenshots()", async () => {
		const error = new Error("screenshots failed");
		loaders.loadRemoteApi.mockResolvedValueOnce(
			makeTraceInfoData({
				loadScreenshots: () => Promise.reject(error),
			}),
		);

		let dispose!: () => void;
		let loader!: ReturnType<typeof useTraceInfoLoader>;
		createRoot((d) => {
			dispose = d;
			loader = useTraceInfoLoader(
				() => ({
					kind: "remote-api",
					url: "https://example.com/api",
					traceToken: null,
				}),
				"comparison",
			);
		});

		try {
			flush();
			await settlePromises();

			const info = loader.traceInfo();
			expect(info).toBeDefined();
			expect(() => info?.screenshots()).not.toThrow();
			expect(info?.screenshots()).toEqual([]);
			expect(info?.screenshotsLoading()).toBe(false);
			expect(info?.screenshotsError?.()).toBe(error);
		} finally {
			dispose();
		}
	});

	it("returns loaded screenshots with no screenshotsError on success", async () => {
		const frames: ScreenshotInfo[] = [
			{
				timestamp: 1500,
				url: "/screenshots/frame.jpeg",
				pageId: "page@1",
			},
		];
		loaders.loadRemoteApi.mockResolvedValueOnce(
			makeTraceInfoData({
				loadScreenshots: async () => frames,
			}),
		);

		let dispose!: () => void;
		let loader!: ReturnType<typeof useTraceInfoLoader>;
		createRoot((d) => {
			dispose = d;
			loader = useTraceInfoLoader(() => ({
				kind: "remote-api",
				url: "https://example.com/api",
				traceToken: null,
			}));
		});

		try {
			flush();
			await settlePromises();

			const info = loader.traceInfo();
			expect(info?.screenshots()).toEqual(frames);
			expect(info?.screenshotsLoading()).toBe(false);
			expect(info?.screenshotsError?.()).toBeUndefined();
		} finally {
			dispose();
		}
	});

	it("ignores stale screenshot rejections after the source changes", async () => {
		const firstScreenshots = deferred<ScreenshotInfo[]>();
		const secondFrames: ScreenshotInfo[] = [
			{
				timestamp: 2000,
				url: "/screenshots/second.jpeg",
				pageId: "page@2",
			},
		];
		loaders.loadRemoteApi
			.mockResolvedValueOnce(
				makeTraceInfoData({
					loadScreenshots: () => firstScreenshots.promise,
				}),
			)
			.mockResolvedValueOnce(
				makeTraceInfoData({
					loadScreenshots: async () => secondFrames,
				}),
			);

		let dispose!: () => void;
		let setSource!: (next: TraceSource | null) => void;
		let loader!: ReturnType<typeof useTraceInfoLoader>;
		createRoot((d) => {
			dispose = d;
			const [source, updateSource] = createSignal<TraceSource | null>({
				kind: "remote-api",
				url: "https://example.com/first",
				traceToken: null,
			});
			setSource = updateSource;
			loader = useTraceInfoLoader(source);
		});

		try {
			flush();
			await settlePromises();
			expect(loader.traceInfo()?.screenshotsLoading()).toBe(true);

			setSource({
				kind: "remote-api",
				url: "https://example.com/second",
				traceToken: null,
			});
			flush();
			await settlePromises();

			firstScreenshots.reject(new Error("stale failure"));
			await settlePromises();

			const info = loader.traceInfo();
			expect(info?.screenshots()).toEqual(secondFrames);
			expect(info?.screenshotsLoading()).toBe(false);
			expect(info?.screenshotsError?.()).toBeUndefined();
		} finally {
			dispose();
		}
	});

	it("unloads its slot even when disposed before the first flush", () => {
		let dispose!: () => void;
		createRoot((d) => {
			dispose = d;
			useTraceInfoLoader(() => null, "comparison");
		});

		dispose();
		expect(loaders.unloadTrace).toHaveBeenCalledWith("comparison");
	});
});
