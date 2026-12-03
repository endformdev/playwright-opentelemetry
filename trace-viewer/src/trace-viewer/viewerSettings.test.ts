import { createRoot, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createViewerSettings,
	DEFAULT_VIEWER_SETTINGS,
	parseViewerSettings,
	readViewerSettings,
} from "./viewerSettings";

describe("parseViewerSettings", () => {
	it("uses defaults when nothing is stored", () => {
		expect(parseViewerSettings(null)).toEqual(DEFAULT_VIEWER_SETTINGS);
	});

	it("uses defaults for invalid JSON", () => {
		expect(parseViewerSettings("{")).toEqual(DEFAULT_VIEWER_SETTINGS);
	});

	it("ignores unknown settings", () => {
		expect(parseViewerSettings(JSON.stringify({ unknown: false }))).toEqual(
			DEFAULT_VIEWER_SETTINGS,
		);
	});

	it("keeps a stored player screen and ignores unknown ones", () => {
		expect(
			parseViewerSettings(JSON.stringify({ playerScreen: "filmstrip" })),
		).toEqual({ ...DEFAULT_VIEWER_SETTINGS, playerScreen: "filmstrip" });
		expect(
			parseViewerSettings(JSON.stringify({ playerScreen: "cinema" })),
		).toEqual(DEFAULT_VIEWER_SETTINGS);
	});

	it("keeps stored playback choices and ignores invalid ones", () => {
		expect(
			parseViewerSettings(
				JSON.stringify({ playbackHolds: false, playbackSpeed: 0.5 }),
			),
		).toEqual({
			...DEFAULT_VIEWER_SETTINGS,
			playbackHolds: false,
			playbackSpeed: 0.5,
		});
		expect(
			parseViewerSettings(
				JSON.stringify({ playbackHolds: "no", playbackSpeed: 3 }),
			),
		).toEqual(DEFAULT_VIEWER_SETTINGS);
	});

	it("keeps stored booleans and fills in missing or invalid keys", () => {
		expect(
			parseViewerSettings(
				JSON.stringify({ stepViewer: false, browser: "no", unknown: true }),
			),
		).toEqual({ ...DEFAULT_VIEWER_SETTINGS, stepViewer: false });
	});
});

function stubLocalStorage(initial: Record<string, string> = {}) {
	const data = new Map(Object.entries(initial));
	const storage = {
		getItem: vi.fn((key: string) => data.get(key) ?? null),
		setItem: vi.fn((key: string, value: string) => {
			data.set(key, value);
		}),
	};
	vi.stubGlobal("localStorage", storage);
	return storage;
}

describe("createViewerSettings", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("reads saved settings without creating reactive state", () => {
		stubLocalStorage({
			"trace-viewer-settings": JSON.stringify({ browser: false }),
		});
		expect(readViewerSettings()).toEqual({
			...DEFAULT_VIEWER_SETTINGS,
			browser: false,
		});
	});

	it("chains updates in one task and persists once flushed", () => {
		const storage = stubLocalStorage();
		let dispose!: () => void;
		let handle!: ReturnType<typeof createViewerSettings>;

		createRoot((d) => {
			dispose = d;
			handle = createViewerSettings();
		});

		try {
			flush();
			expect(storage.setItem).not.toHaveBeenCalled();

			handle.setSetting("stepViewer", false);
			handle.setSetting("playbackSpeed", 0.5);
			flush();

			const expected = {
				...DEFAULT_VIEWER_SETTINGS,
				stepViewer: false,
				playbackSpeed: 0.5,
			};
			expect(handle.settings()).toEqual(expected);
			expect(storage.setItem).toHaveBeenCalledTimes(1);
			expect(storage.setItem).toHaveBeenCalledWith(
				"trace-viewer-settings",
				JSON.stringify(expected),
			);
		} finally {
			dispose();
		}
	});

	it("keeps changes in memory when initialized with explicit settings", () => {
		const storage = stubLocalStorage();
		const initial = { ...DEFAULT_VIEWER_SETTINGS, external: false };
		let dispose!: () => void;
		let handle!: ReturnType<typeof createViewerSettings>;

		createRoot((d) => {
			dispose = d;
			handle = createViewerSettings(initial);
		});

		try {
			flush();
			handle.setSetting("steps", false);
			handle.setSetting("browser", false);
			flush();

			expect(handle.settings()).toEqual({
				...initial,
				steps: false,
				browser: false,
			});
			expect(storage.setItem).not.toHaveBeenCalled();
		} finally {
			dispose();
		}
	});
});
