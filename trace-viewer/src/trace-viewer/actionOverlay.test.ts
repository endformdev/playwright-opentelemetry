import { describe, expect, it } from "vitest";
import type { TraceAction } from "../trace-info-loader";
import {
	ACTION_HOLD_MS,
	findActionOverlay,
	POINTER_BOX_HOLD_MS,
	placeActionOverlay,
	placeContainedImage,
} from "./actionOverlay";

const clickAction: TraceAction = {
	pageId: "page-0",
	start: 1000,
	end: 1050,
	method: "click",
	point: { x: 100, y: 50 },
	box: { x: 40, y: 30, width: 120, height: 40 },
	failed: false,
};

describe("findActionOverlay", () => {
	it("shows an action at full opacity during the call and fades it out over the hold", () => {
		expect(findActionOverlay([clickAction], "page-0", 999)).toBeNull();
		expect(findActionOverlay([clickAction], "page-0", 1000)).toEqual({
			method: "click",
			failed: false,
			opacity: 1,
			point: { x: 100, y: 50 },
			box: { x: 40, y: 30, width: 120, height: 40 },
		});
		const late = findActionOverlay(
			[clickAction],
			"page-0",
			1050 + ACTION_HOLD_MS - 1,
		);
		expect(late).not.toBeNull();
		expect(late?.opacity).toBeGreaterThan(0);
		expect(late?.opacity).toBeLessThan(0.1);
		expect(
			findActionOverlay([clickAction], "page-0", 1050 + ACTION_HOLD_MS),
		).toBeNull();
	});

	it("says which part of a playback hold the action is in", () => {
		const aiming = {
			action: clickAction,
			phase: "aim",
			progress: 0.5,
		} as const;
		expect(findActionOverlay([clickAction], "page-0", 1000, aiming)).toEqual({
			method: "click",
			failed: false,
			opacity: 1,
			point: { x: 100, y: 50 },
			box: { x: 40, y: 30, width: 120, height: 40 },
			hold: { phase: "aim", progress: 0.5 },
		});
	});

	it("keeps the element box and full strength for all of a hold", () => {
		const landed = {
			action: clickAction,
			phase: "landed",
			progress: 0.9,
		} as const;
		const overlay = findActionOverlay(
			[clickAction],
			"page-0",
			1050 + POINTER_BOX_HOLD_MS + 50,
			landed,
		);
		expect(overlay?.box).toEqual(clickAction.box);
		expect(overlay?.opacity).toBe(1);
		expect(overlay?.hold).toEqual({ phase: "landed", progress: 0.9 });
	});

	it("ignores a hold on another action", () => {
		const other: TraceAction = { ...clickAction, pageId: "page-1" };
		const held = { action: other, phase: "aim", progress: 0.5 } as const;
		const overlay = findActionOverlay(
			[clickAction, other],
			"page-0",
			1000,
			held,
		);
		expect(overlay?.hold).toBeUndefined();
	});

	it("drops the element box before the click point on successful pointer actions", () => {
		const withBox = findActionOverlay(
			[clickAction],
			"page-0",
			1050 + POINTER_BOX_HOLD_MS - 1,
		);
		expect(withBox?.box).toEqual(clickAction.box);
		expect(withBox?.opacity).toBeGreaterThan(0.9);

		const afterBox = findActionOverlay(
			[clickAction],
			"page-0",
			1050 + POINTER_BOX_HOLD_MS,
		);
		expect(afterBox?.box).toBeUndefined();
		expect(afterBox?.point).toEqual(clickAction.point);
		expect(afterBox?.opacity).toBeGreaterThan(0.9);
	});

	it("keeps the element box for the full hold window on box-only and failed actions", () => {
		const fill: TraceAction = {
			pageId: "page-0",
			start: 1000,
			end: 1050,
			method: "fill",
			box: { x: 10, y: 10, width: 200, height: 30 },
			failed: false,
		};
		const failedClick: TraceAction = { ...clickAction, failed: true };
		const at = 1050 + POINTER_BOX_HOLD_MS + 50;

		const fillOverlay = findActionOverlay([fill], "page-0", at);
		expect(fillOverlay?.box).toEqual(fill.box);

		const failedOverlay = findActionOverlay([failedClick], "page-0", at);
		expect(failedOverlay?.box).toEqual(clickAction.box);
	});

	it("immediately replaces an earlier action when a newer one starts on the same page", () => {
		const fillAction: TraceAction = {
			pageId: "page-0",
			start: 1200,
			end: 1260,
			method: "fill",
			box: { x: 10, y: 10, width: 200, height: 30 },
			failed: false,
		};

		expect(
			findActionOverlay([clickAction, fillAction], "page-0", 1199),
		).toEqual(expect.objectContaining({ method: "click" }));
		expect(
			findActionOverlay([clickAction, fillAction], "page-0", 1200),
		).toEqual({
			method: "fill",
			failed: false,
			opacity: 1,
			box: { x: 10, y: 10, width: 200, height: 30 },
		});
	});

	it("keeps pages separate", () => {
		const otherPage: TraceAction = {
			...clickAction,
			pageId: "page-1",
			start: 1100,
			end: 1150,
			method: "hover",
		};

		expect(findActionOverlay([clickAction, otherPage], "page-0", 1120)).toEqual(
			expect.objectContaining({ method: "click" }),
		);
		expect(findActionOverlay([clickAction, otherPage], "page-1", 1120)).toEqual(
			expect.objectContaining({ method: "hover" }),
		);
	});

	it("includes dragFrom only when point is present", () => {
		const drag: TraceAction = {
			pageId: "page-0",
			start: 1000,
			end: 1100,
			method: "dragAndDrop",
			point: { x: 200, y: 150 },
			dragFrom: { x: 20, y: 30 },
			failed: true,
		};

		expect(findActionOverlay([drag], "page-0", 1050)).toEqual({
			method: "dragAndDrop",
			failed: true,
			opacity: 1,
			point: { x: 200, y: 150 },
			dragFrom: { x: 20, y: 30 },
		});
	});
});

describe("placeContainedImage", () => {
	it("centers a letterboxed image inside a taller container", () => {
		expect(
			placeContainedImage(
				{ width: 800, height: 600 },
				{ width: 1600, height: 800 },
			),
		).toEqual({ x: 0, y: 100, width: 800, height: 400 });
	});

	it("centers a pillarboxed image inside a wider container", () => {
		expect(
			placeContainedImage(
				{ width: 800, height: 600 },
				{ width: 400, height: 600 },
			),
		).toEqual({ x: 200, y: 0, width: 400, height: 600 });
	});

	it("returns null when either dimension is zero", () => {
		expect(
			placeContainedImage(
				{ width: 0, height: 600 },
				{ width: 800, height: 600 },
			),
		).toBeNull();
		expect(
			placeContainedImage(
				{ width: 800, height: 600 },
				{ width: 800, height: 0 },
			),
		).toBeNull();
	});
});

describe("placeActionOverlay", () => {
	const viewport = { width: 1280, height: 720 };
	const image = { width: 640, height: 360 };

	it("scales points, boxes, and drag lines from viewport CSS pixels to image pixels", () => {
		expect(
			placeActionOverlay(
				{
					method: "dragAndDrop",
					failed: false,
					opacity: 0.8,
					point: { x: 400, y: 200 },
					dragFrom: { x: 100, y: 50 },
					box: { x: 300, y: 160, width: 200, height: 80 },
				},
				viewport,
				image,
			),
		).toEqual({
			method: "dragAndDrop",
			failed: false,
			opacity: 0.8,
			point: { x: 200, y: 100 },
			dragFrom: { x: 50, y: 25 },
			box: { x: 150, y: 80, width: 100, height: 40 },
		});
	});

	it("returns null when the image aspect ratio disagrees with the viewport", () => {
		expect(
			placeActionOverlay(
				{
					method: "click",
					failed: false,
					opacity: 1,
					point: { x: 100, y: 100 },
				},
				{ width: 1280, height: 720 },
				{ width: 400, height: 400 },
			),
		).toBeNull();
	});

	it("clips points and boxes that lie completely outside the viewport", () => {
		expect(
			placeActionOverlay(
				{
					method: "click",
					failed: false,
					opacity: 1,
					point: { x: 1500, y: 100 },
					box: { x: 1400, y: 50, width: 100, height: 40 },
				},
				viewport,
				image,
			),
		).toBeNull();

		expect(
			placeActionOverlay(
				{
					method: "fill",
					failed: false,
					opacity: 1,
					box: { x: -20, y: 100, width: 60, height: 40 },
				},
				viewport,
				image,
			),
		).toEqual({
			method: "fill",
			failed: false,
			opacity: 1,
			box: { x: -10, y: 50, width: 30, height: 20 },
		});
	});

	it("keeps keyboard overlays even without viewport metadata or matching aspect ratio", () => {
		const keyOverlay = {
			method: "keyboardPress",
			failed: false,
			opacity: 1,
			keys: [{ key: "Meta+K", count: 1 }],
		};
		expect(placeActionOverlay(keyOverlay, null, image)).toEqual(keyOverlay);
		expect(
			placeActionOverlay(
				{
					...keyOverlay,
					method: "press",
					box: { x: 100, y: 100, width: 80, height: 30 },
				},
				{ width: 1280, height: 720 },
				{ width: 400, height: 400 },
			),
		).toEqual({
			method: "press",
			failed: false,
			opacity: 1,
			keys: [{ key: "Meta+K", count: 1 }],
		});
	});
});

describe("keyboard action bursts in findActionOverlay", () => {
	function keyAction(
		start: number,
		end: number,
		key: string,
		extra: Partial<TraceAction> = {},
	): TraceAction {
		return {
			pageId: "page-0",
			start,
			end,
			method: "keyboardPress",
			key,
			failed: false,
			...extra,
		};
	}

	it("folds consecutive presses of the same key within the burst window into a count", () => {
		const actions = [
			keyAction(1000, 1020, "ArrowDown"),
			keyAction(1120, 1140, "ArrowDown"),
			keyAction(1240, 1260, "ArrowDown"),
		];
		expect(findActionOverlay(actions, "page-0", 1250)).toEqual({
			method: "keyboardPress",
			failed: false,
			opacity: 1,
			keys: [{ key: "ArrowDown", count: 3 }],
		});
	});

	it("keeps a trail of up to three distinct keys across a fast sequence", () => {
		const actions = [
			keyAction(1000, 1020, "Escape"),
			keyAction(1100, 1120, "Meta+K"),
			keyAction(1250, 1270, "ArrowDown"),
			keyAction(1360, 1380, "ArrowDown"),
			keyAction(1470, 1490, "ArrowDown"),
			keyAction(1650, 1670, "Enter", {
				method: "press",
				box: { x: 20, y: 40, width: 180, height: 32 },
			}),
		];
		expect(findActionOverlay(actions, "page-0", 1660)).toEqual({
			method: "press",
			failed: false,
			opacity: 1,
			box: { x: 20, y: 40, width: 180, height: 32 },
			keys: [
				{ key: "Meta+K", count: 1 },
				{ key: "ArrowDown", count: 3 },
				{ key: "Enter", count: 1 },
			],
		});
	});

	it("breaks the burst on long pauses, non-key actions, or failure transitions", () => {
		const longGap = [
			keyAction(1000, 1020, "Meta+K"),
			keyAction(3000, 3020, "Enter"),
		];
		expect(findActionOverlay(longGap, "page-0", 3010)?.keys).toEqual([
			{ key: "Enter", count: 1 },
		]);

		const withClick = [
			keyAction(1000, 1020, "Tab"),
			{ ...clickAction, start: 1050, end: 1090 },
			keyAction(1150, 1170, "Tab"),
		];
		expect(findActionOverlay(withClick, "page-0", 1160)?.keys).toEqual([
			{ key: "Tab", count: 1 },
		]);

		const withFailure = [
			keyAction(1000, 1020, "Enter"),
			keyAction(1100, 1120, "Enter", { failed: true }),
		];
		expect(findActionOverlay(withFailure, "page-0", 1110)?.keys).toEqual([
			{ key: "Enter", count: 1 },
			{ key: "Enter", count: 1 },
		]);
	});

	it("ignores actions from other pages when assembling a keyboard burst", () => {
		const actions = [
			keyAction(1000, 1020, "ArrowDown", { pageId: "page-0" }),
			keyAction(1050, 1070, "Escape", { pageId: "page-1" }),
			keyAction(1100, 1120, "ArrowDown", { pageId: "page-0" }),
		];
		expect(findActionOverlay(actions, "page-0", 1110)?.keys).toEqual([
			{ key: "ArrowDown", count: 2 },
		]);
	});
});
