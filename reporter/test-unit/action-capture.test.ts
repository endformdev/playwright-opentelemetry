import type { BrowserContext } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";
import {
	ActionCapture,
	type ActionElement,
	ActionRecorder,
	normalizeActionKey,
	parseServerCall,
} from "../src/fixture/action-capture";

describe("ActionRecorder", () => {
	it("records a pointer click from its input to its end, with point and box", async () => {
		let now = 1000;
		const recorder = new ActionRecorder(() => now);

		recorder.input({
			callId: "call@1",
			pageId: "page-0",
			method: "click",
			point: { x: 100.456, y: 50.123 },
			box: { x: 40.004, y: 30.999, width: 120, height: 40 },
		});
		now = 1035;
		recorder.callEnded("call@1", false);

		expect(await recorder.finish()).toEqual([
			{
				pageId: "page-0",
				start: 1000,
				end: 1035,
				method: "click",
				point: { x: 100.46, y: 50.12 },
				box: { x: 40, y: 31, width: 120, height: 40 },
			},
		]);
	});

	it("keeps the latest coordinates on retries and marks failed calls", async () => {
		let now = 1000;
		const recorder = new ActionRecorder(() => now);

		recorder.input({
			callId: "call@1",
			pageId: "page-0",
			method: "click",
			point: { x: 10, y: 20 },
			box: { x: 0, y: 0, width: 20, height: 40 },
		});
		now = 1200;
		recorder.input({
			callId: "call@1",
			pageId: "page-0",
			method: "click",
			point: { x: 50, y: 60 },
			box: { x: 40, y: 40, width: 20, height: 40 },
		});
		now = 1500;
		recorder.callEnded("call@1", true);

		expect(await recorder.finish()).toEqual([
			{
				pageId: "page-0",
				start: 1000,
				end: 1500,
				method: "click",
				point: { x: 50, y: 60 },
				box: { x: 40, y: 40, width: 20, height: 40 },
				failed: true,
			},
		]);
	});

	it("records dragFrom and drop target for dragAndDrop", async () => {
		let now = 2000;
		const recorder = new ActionRecorder(() => now);

		recorder.input({
			callId: "call@drag",
			pageId: "page-0",
			method: "dragAndDrop",
			point: { x: 50, y: 60 },
		});
		now = 2020;
		recorder.input({
			callId: "call@drag",
			pageId: "page-0",
			method: "dragAndDrop",
			point: { x: 300, y: 180 },
			box: { x: 250, y: 150, width: 100, height: 60 },
		});
		now = 2080;
		recorder.callEnded("call@drag", false);

		expect(await recorder.finish()).toEqual([
			{
				pageId: "page-0",
				start: 2000,
				end: 2080,
				method: "dragAndDrop",
				point: { x: 300, y: 180 },
				box: { x: 250, y: 150, width: 100, height: 60 },
				dragFrom: { x: 50, y: 60 },
			},
		]);
	});

	it("re-measures non-pointer element actions once at call end and releases the handle", async () => {
		let now = 3000;
		const recorder = new ActionRecorder(() => now);
		const release = vi.fn();
		const measure = vi.fn(async () => ({
			x: 120,
			y: 220,
			width: 200,
			height: 30,
		}));
		const element: ActionElement = { measure, release };

		recorder.input({
			callId: "call@fill",
			pageId: "page-0",
			method: "fill",
			box: { x: 10, y: 900, width: 200, height: 30 },
			boxInChildFrame: true,
			element,
		});
		expect(measure).not.toHaveBeenCalled();

		now = 3050;
		recorder.callEnded("call@fill", false);

		expect(await recorder.finish()).toEqual([
			{
				pageId: "page-0",
				start: 3000,
				end: 3050,
				method: "fill",
				box: { x: 120, y: 220, width: 200, height: 30 },
			},
		]);
		expect(measure).toHaveBeenCalledOnce();
		expect(release).toHaveBeenCalledOnce();
	});

	it("drops an iframe-local fallback box if post-call re-measurement fails, but keeps main-frame fallback", async () => {
		let now = 4000;
		const recorder = new ActionRecorder(() => now);
		const releaseIframe = vi.fn();
		const releaseMain = vi.fn();

		recorder.input({
			callId: "call@iframe-fill",
			pageId: "page-0",
			method: "fill",
			box: { x: 10, y: 20, width: 100, height: 30 },
			boxInChildFrame: true,
			element: {
				measure: async () => null,
				release: releaseIframe,
			},
		});
		recorder.callEnded("call@iframe-fill", false);

		now = 4100;
		recorder.input({
			callId: "call@main-fill",
			pageId: "page-0",
			method: "fill",
			box: { x: 40, y: 80, width: 100, height: 30 },
			boxInChildFrame: false,
			element: {
				measure: async () => {
					throw new Error("element detached");
				},
				release: releaseMain,
			},
		});
		recorder.callEnded("call@main-fill", false);

		expect(await recorder.finish()).toEqual([
			{
				pageId: "page-0",
				start: 4100,
				end: 4100,
				method: "fill",
				box: { x: 40, y: 80, width: 100, height: 30 },
			},
		]);
		expect(releaseIframe).toHaveBeenCalledOnce();
		expect(releaseMain).toHaveBeenCalledOnce();
	});

	it("drops open calls and releases their handles on finish, and orders completed calls by start", async () => {
		let now = 5000;
		const recorder = new ActionRecorder(() => now);
		const releaseOpen = vi.fn();

		recorder.input({
			callId: "call@open",
			pageId: "page-0",
			method: "fill",
			box: { x: 0, y: 0, width: 10, height: 10 },
			element: {
				measure: async () => null,
				release: releaseOpen,
			},
		});

		now = 5100;
		recorder.input({
			callId: "call@second",
			pageId: "page-0",
			method: "click",
			point: { x: 20, y: 20 },
		});
		now = 5050;
		recorder.input({
			callId: "call@first",
			pageId: "page-0",
			method: "click",
			point: { x: 10, y: 10 },
		});
		now = 5200;
		recorder.callEnded("call@second", false);
		recorder.callEnded("call@first", false);

		const actions = await recorder.finish();
		expect(actions.map((a) => a.point)).toEqual([
			{ x: 10, y: 10 },
			{ x: 20, y: 20 },
		]);
		expect(releaseOpen).toHaveBeenCalledOnce();
	});

	it("takes the box of an element-only input from its post-call measurement", async () => {
		let now = 6000;
		const recorder = new ActionRecorder(() => now);
		const release = vi.fn();

		recorder.input({
			callId: "call@fill",
			pageId: "page-0",
			method: "fill",
			element: {
				measure: async () => ({ x: 5, y: 6, width: 70, height: 20 }),
				release,
			},
		});
		now = 6040;
		recorder.callEnded("call@fill", false);

		expect(await recorder.finish()).toEqual([
			{
				pageId: "page-0",
				start: 6000,
				end: 6040,
				method: "fill",
				box: { x: 5, y: 6, width: 70, height: 20 },
			},
		]);
		expect(release).toHaveBeenCalledOnce();
	});

	it("drops an element-only input whose element can't be measured and releases its handle", async () => {
		const recorder = new ActionRecorder(() => 1000);
		const release = vi.fn();

		recorder.input({
			callId: "call@key",
			pageId: "page-0",
			method: "press",
			element: { measure: async () => null, release },
		});
		recorder.callEnded("call@key", false);

		expect(await recorder.finish()).toEqual([]);
		expect(release).toHaveBeenCalledOnce();
	});

	it("ignores inputs with no point, box, key, or element", async () => {
		const recorder = new ActionRecorder(() => 1000);

		recorder.input({ callId: "call@key", pageId: "page-0", method: "press" });
		recorder.callEnded("call@key", false);

		expect(await recorder.finish()).toEqual([]);
	});

	it("records key-only actions and element press actions with both box and key", async () => {
		let now = 7000;
		const recorder = new ActionRecorder(() => now);

		recorder.input({
			callId: "call@kbd",
			pageId: "page-0",
			method: "keyboardPress",
			key: "Meta+K",
		});
		now = 7015;
		recorder.callEnded("call@kbd", false);

		now = 7100;
		recorder.input({
			callId: "call@elpress",
			pageId: "page-0",
			method: "press",
			key: "Enter",
			box: { x: 20, y: 30, width: 150, height: 32 },
		});
		now = 7120;
		recorder.callEnded("call@elpress", false);

		expect(await recorder.finish()).toEqual([
			{
				pageId: "page-0",
				start: 7000,
				end: 7015,
				method: "keyboardPress",
				key: "Meta+K",
			},
			{
				pageId: "page-0",
				start: 7100,
				end: 7120,
				method: "press",
				box: { x: 20, y: 30, width: 150, height: 32 },
				key: "Enter",
			},
		]);
	});

	it("tracks held modifiers per page without emitting standalone modifier down/up entries", async () => {
		let now = 8000;
		const recorder = new ActionRecorder(() => now);

		recorder.input({
			callId: "call@shift-down",
			pageId: "page-0",
			method: "keyboardDown",
			key: "Shift",
		});
		recorder.callEnded("call@shift-down", false);

		now = 8020;
		recorder.input({
			callId: "call@tab",
			pageId: "page-0",
			method: "keyboardPress",
			key: "Tab",
		});
		now = 8030;
		recorder.callEnded("call@tab", false);

		// Another page does not inherit page-0's held Shift.
		now = 8040;
		recorder.input({
			callId: "call@other-page",
			pageId: "page-1",
			method: "keyboardPress",
			key: "Tab",
		});
		now = 8050;
		recorder.callEnded("call@other-page", false);

		// Releasing Shift stops prepending it to subsequent keys.
		now = 8060;
		recorder.input({
			callId: "call@shift-up",
			pageId: "page-0",
			method: "keyboardUp",
			key: "Shift",
		});
		recorder.callEnded("call@shift-up", false);

		now = 8080;
		recorder.input({
			callId: "call@plain-tab",
			pageId: "page-0",
			method: "keyboardPress",
			key: "Tab",
		});
		now = 8090;
		recorder.callEnded("call@plain-tab", false);

		expect(await recorder.finish()).toEqual([
			{
				pageId: "page-0",
				start: 8020,
				end: 8030,
				method: "keyboardPress",
				key: "Shift+Tab",
			},
			{
				pageId: "page-1",
				start: 8040,
				end: 8050,
				method: "keyboardPress",
				key: "Tab",
			},
			{
				pageId: "page-0",
				start: 8080,
				end: 8090,
				method: "keyboardPress",
				key: "Tab",
			},
		]);
	});

	it("clears held modifiers reused in a completed press while keeping unrelated held modifiers", async () => {
		let now = 9000;
		const recorder = new ActionRecorder(() => now);

		recorder.input({
			callId: "call@ctrl-down",
			pageId: "page-0",
			method: "keyboardDown",
			key: "Control",
		});
		recorder.callEnded("call@ctrl-down", false);

		recorder.input({
			callId: "call@shift-down",
			pageId: "page-0",
			method: "keyboardDown",
			key: "Shift",
		});
		recorder.callEnded("call@shift-down", false);

		// A failed press does not release held modifiers.
		now = 9010;
		recorder.input({
			callId: "call@failed-press",
			pageId: "page-0",
			method: "press",
			key: "Shift+Tab",
			box: { x: 10, y: 10, width: 80, height: 24 },
		});
		now = 9020;
		recorder.callEnded("call@failed-press", true);

		// A completed press that explicitly names Shift releases Shift, leaving Control down.
		now = 9030;
		recorder.input({
			callId: "call@shift-tab",
			pageId: "page-0",
			method: "keyboardPress",
			key: "Shift+Tab",
		});
		now = 9040;
		recorder.callEnded("call@shift-tab", false);

		// The next plain Tab still has Control held, but Shift is gone.
		now = 9050;
		recorder.input({
			callId: "call@next-tab",
			pageId: "page-0",
			method: "keyboardPress",
			key: "Tab",
		});
		now = 9060;
		recorder.callEnded("call@next-tab", false);

		// Pressing Control+K releases Control too.
		now = 9070;
		recorder.input({
			callId: "call@ctrl-k",
			pageId: "page-0",
			method: "press",
			key: "Control+K",
			box: { x: 10, y: 10, width: 80, height: 24 },
		});
		now = 9080;
		recorder.callEnded("call@ctrl-k", false);

		now = 9090;
		recorder.input({
			callId: "call@plain-enter",
			pageId: "page-0",
			method: "keyboardPress",
			key: "Enter",
		});
		now = 9100;
		recorder.callEnded("call@plain-enter", false);

		expect(await recorder.finish()).toEqual([
			{
				pageId: "page-0",
				start: 9010,
				end: 9020,
				method: "press",
				box: { x: 10, y: 10, width: 80, height: 24 },
				key: "Control+Shift+Tab",
				failed: true,
			},
			{
				pageId: "page-0",
				start: 9030,
				end: 9040,
				method: "keyboardPress",
				key: "Control+Shift+Tab",
			},
			{
				pageId: "page-0",
				start: 9050,
				end: 9060,
				method: "keyboardPress",
				key: "Control+Tab",
			},
			{
				pageId: "page-0",
				start: 9070,
				end: 9080,
				method: "press",
				box: { x: 10, y: 10, width: 80, height: 24 },
				key: "Control+K",
			},
			{
				pageId: "page-0",
				start: 9090,
				end: 9100,
				method: "keyboardPress",
				key: "Enter",
			},
		]);
	});
});

describe("normalizeActionKey", () => {
	it("resolves ControlOrMeta by platform and normalizes sided modifiers and Space", () => {
		expect(normalizeActionKey("ControlOrMeta+K", "darwin")).toBe("Meta+K");
		expect(normalizeActionKey("ControlOrMeta+K", "linux")).toBe("Control+K");
		expect(normalizeActionKey("ShiftLeft+Tab", "linux")).toBe("Shift+Tab");
		expect(normalizeActionKey(" ", "linux")).toBe("Space");
		expect(normalizeActionKey("Control++", "linux")).toBe("Control++");
		expect(normalizeActionKey("", "linux")).toBeUndefined();
	});
});

describe("parseServerCall", () => {
	const sdkObject = { attribution: { page: { guid: "page@1" } } };

	it("parses the (progress, sdkObject, point, box) arguments of Playwright 1.63+", () => {
		expect(
			parseServerCall([
				{
					metadata: {
						id: "call@1",
						method: "click",
						internal: false,
						error: { error: { message: "boom" } },
					},
				},
				sdkObject,
				{ x: 15, y: 25 },
				{ x: 10, y: 20, width: 30, height: 20 },
			]),
		).toEqual({
			id: "call@1",
			method: "click",
			internal: false,
			failed: true,
			sdkObject,
			point: { x: 15, y: 25 },
			box: { x: 10, y: 20, width: 30, height: 20 },
		});
	});

	it("parses the (sdkObject, metadata, point, box) arguments of Playwright 1.61 and 1.62", () => {
		expect(
			parseServerCall([
				sdkObject,
				{ id: "call@1", method: "click", internal: true },
				{ x: 15, y: 25 },
				{ x: 10, y: 20, width: 30, height: 20 },
			]),
		).toEqual({
			id: "call@1",
			method: "click",
			internal: true,
			failed: false,
			sdkObject,
			point: { x: 15, y: 25 },
			box: { x: 10, y: 20, width: 30, height: 20 },
		});
	});

	it("extracts normalized keys for keyboard methods and never reads fill or type text", () => {
		expect(
			parseServerCall(
				[
					{
						metadata: {
							id: "call@key",
							method: "keyboardPress",
							params: { key: "ControlOrMeta+K" },
						},
					},
					sdkObject,
				],
				"darwin",
			),
		).toEqual({
			id: "call@key",
			method: "keyboardPress",
			internal: false,
			failed: false,
			sdkObject,
			point: undefined,
			box: undefined,
			key: "Meta+K",
		});

		expect(
			parseServerCall([
				{
					metadata: {
						id: "call@fill",
						method: "fill",
						params: { value: "hunter2", key: "ignored" },
					},
				},
				sdkObject,
			]),
		).toEqual({
			id: "call@fill",
			method: "fill",
			internal: false,
			failed: false,
			sdkObject,
			point: undefined,
			box: undefined,
		});

		expect(
			parseServerCall([
				{
					metadata: {
						id: "call@type",
						method: "keyboardType",
						params: { text: "hunter2" },
					},
				},
				sdkObject,
			]),
		).toEqual({
			id: "call@type",
			method: "keyboardType",
			internal: false,
			failed: false,
			sdkObject,
			point: undefined,
			box: undefined,
		});
	});

	it("returns undefined for unrecognized shapes", () => {
		expect(parseServerCall([{}, {}])).toBeUndefined();
		expect(
			parseServerCall([{ id: "call@1", method: "click" }]),
		).toBeUndefined();
	});

	it("extracts type, location, context attribution, and newPage resultPageGuid", () => {
		const sdkWithContext = {
			attribution: {
				context: { guid: "browser-context@1" },
				page: { guid: "page@1" },
			},
		};
		expect(
			parseServerCall([
				{
					metadata: {
						id: "call@10",
						type: "Frame",
						method: "expect",
						location: { file: "/tests/app.spec.ts", line: 12, column: 28 },
					},
				},
				sdkWithContext,
			]),
		).toEqual({
			id: "call@10",
			type: "Frame",
			method: "expect",
			internal: false,
			failed: false,
			sdkObject: sdkWithContext,
			point: undefined,
			box: undefined,
			location: { file: "/tests/app.spec.ts", line: 12, column: 28 },
		});

		expect(
			parseServerCall([
				sdkWithContext,
				{
					id: "call@11",
					type: "BrowserContext",
					method: "newPage",
					result: { page: { _object: { guid: "page@created" } } },
				},
			]),
		).toEqual({
			id: "call@11",
			type: "BrowserContext",
			method: "newPage",
			internal: false,
			failed: false,
			sdkObject: sdkWithContext,
			point: undefined,
			box: undefined,
			resultPageGuid: "page@created",
		});

		expect(
			parseServerCall([
				{
					metadata: {
						id: "call@12",
						type: "Browser",
						method: "newContext",
						result: { context: { _guid: "browser-context@created" } },
					},
				},
				sdkWithContext,
			]),
		).toEqual({
			id: "call@12",
			type: "Browser",
			method: "newContext",
			internal: false,
			failed: false,
			sdkObject: sdkWithContext,
			point: undefined,
			box: undefined,
			resultContextGuid: "browser-context@created",
		});
	});
});

describe("ActionCapture", () => {
	it("subscribes to server instrumentation, records actions, and unsubscribes on stop", async () => {
		const listeners: Array<{
			onBeforeInputAction: (...args: unknown[]) => Promise<void>;
			onAfterCall: (...args: unknown[]) => Promise<void>;
		}> = [];
		const serverContext = {
			instrumentation: {
				addListener: vi.fn((listener) => listeners.push(listener)),
				removeListener: vi.fn(),
			},
		};
		const context = {
			_connection: { toImpl: () => serverContext },
		} as unknown as BrowserContext;

		const capture = new ActionCapture((guid) =>
			guid === "page@1" ? "page-0" : undefined,
		);
		capture.addContext(context);

		const mainFrame = {};
		const sdkObject = {
			attribution: {
				page: { guid: "page@1", mainFrame: () => mainFrame },
				frame: mainFrame,
			},
		};
		const progress = { metadata: { id: "call@1", method: "click" } };
		await listeners[0].onBeforeInputAction(
			progress,
			sdkObject,
			{ x: 15, y: 25 },
			{ x: 10, y: 20, width: 30, height: 20 },
		);
		// Internal calls are ignored.
		await listeners[0].onBeforeInputAction(
			{ metadata: { id: "call@internal", method: "click", internal: true } },
			sdkObject,
			{ x: 1, y: 1 },
		);
		await listeners[0].onAfterCall(progress, sdkObject);

		const keyProgress = {
			metadata: {
				id: "call@2",
				method: "keyboardPress",
				params: { key: "Enter" },
			},
		};
		await listeners[0].onBeforeInputAction(keyProgress, sdkObject);
		await listeners[0].onAfterCall(keyProgress, sdkObject);

		const result = await capture.stop();
		expect(result).toEqual({
			version: 1,
			actions: [
				expect.objectContaining({
					pageId: "page-0",
					method: "click",
					point: { x: 15, y: 25 },
					box: { x: 10, y: 20, width: 30, height: 20 },
				}),
				expect.objectContaining({
					pageId: "page-0",
					method: "keyboardPress",
					key: "Enter",
				}),
			],
		});
		expect(serverContext.instrumentation.removeListener).toHaveBeenCalledWith(
			listeners[0],
		);
	});

	it("records the actions of Playwright 1.61 and 1.62, measuring elements that come without a box", async () => {
		let listener:
			| {
					onBeforeInputAction: (...args: unknown[]) => Promise<void>;
					onAfterCall: (...args: unknown[]) => Promise<void>;
			  }
			| undefined;
		const context = {
			_connection: {
				toImpl: () => ({
					instrumentation: {
						addListener: (added: typeof listener) => {
							listener = added;
						},
						removeListener: vi.fn(),
					},
				}),
			},
		} as unknown as BrowserContext;
		const capture = new ActionCapture((guid) =>
			guid === "page@1" ? "page-0" : undefined,
		);
		capture.addContext(context);

		const page = { guid: "page@1" };
		const dispose = vi.fn();
		const element = {
			attribution: { page },
			evaluateHandle: async () => ({
				boundingBox: async () => ({ x: 40, y: 50, width: 200, height: 30 }),
				dispose,
			}),
			boundingBox: async () => null,
		};
		const click = { id: "call@click", method: "click" };
		await listener!.onBeforeInputAction(
			element,
			click,
			{ x: 15, y: 25 },
			{ x: 10, y: 20, width: 30, height: 20 },
		);
		await listener!.onAfterCall(element, click);
		const fill = { id: "call@fill", method: "fill" };
		await listener!.onBeforeInputAction(element, fill);
		await listener!.onAfterCall(element, fill);
		// Keyboard input on the page has no element to measure, and records its key.
		const key = {
			id: "call@key",
			method: "keyboardPress",
			params: { key: "Escape" },
		};
		await listener!.onBeforeInputAction({ attribution: { page } }, key);
		await listener!.onAfterCall({ attribution: { page } }, key);

		const result = await capture.stop();
		expect(result?.actions).toEqual([
			expect.objectContaining({ method: "click", point: { x: 15, y: 25 } }),
			expect.objectContaining({
				method: "fill",
				box: { x: 40, y: 50, width: 200, height: 30 },
			}),
			expect.objectContaining({
				method: "keyboardPress",
				key: "Escape",
			}),
		]);
		expect(dispose).toHaveBeenCalledOnce();
	});
});
