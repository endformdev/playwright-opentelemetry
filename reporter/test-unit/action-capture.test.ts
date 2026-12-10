import type { BrowserContext } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ActionCapture,
	type ActionElement,
	ActionRecorder,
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

	it("ignores inputs with no point, box or element", async () => {
		const recorder = new ActionRecorder(() => 1000);

		recorder.input({ callId: "call@key", pageId: "page-0", method: "press" });
		recorder.callEnded("call@key", false);

		expect(await recorder.finish()).toEqual([]);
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

	it("returns undefined for unrecognized shapes", () => {
		expect(parseServerCall([{}, {}])).toBeUndefined();
		expect(
			parseServerCall([{ id: "call@1", method: "click" }]),
		).toBeUndefined();
	});
});

describe("ActionCapture", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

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
		// Keyboard input on the page has no element to measure.
		const key = { id: "call@key", method: "keyboardPress" };
		await listener!.onBeforeInputAction({ attribution: { page } }, key);
		await listener!.onAfterCall({ attribution: { page } }, key);

		const result = await capture.stop();
		expect(result?.actions).toEqual([
			expect.objectContaining({ method: "click", point: { x: 15, y: 25 } }),
			expect.objectContaining({
				method: "fill",
				box: { x: 40, y: 50, width: 200, height: 30 },
			}),
		]);
		expect(dispose).toHaveBeenCalledOnce();
	});

	it("returns undefined without warning when instrumentation is unavailable", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const capture = new ActionCapture(() => "page-0");

		capture.addContext({} as unknown as BrowserContext);
		capture.addContext({} as unknown as BrowserContext);

		expect(await capture.stop()).toBeUndefined();
		expect(warn).not.toHaveBeenCalled();
	});

	it("gives up silently and removes listeners on an unrecognized listener shape", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		let added: {
			onBeforeInputAction: (...args: unknown[]) => Promise<void>;
		} | null = null;
		const removeListener = vi.fn();
		const context = {
			_connection: {
				toImpl: () => ({
					instrumentation: {
						addListener: (listener: typeof added) => {
							added = listener;
						},
						removeListener,
					},
				}),
			},
		} as unknown as BrowserContext;

		const capture = new ActionCapture(() => "page-0");
		capture.addContext(context);
		await added!.onBeforeInputAction({ unexpected: true });

		expect(removeListener).toHaveBeenCalledOnce();
		expect(warn).not.toHaveBeenCalled();
		expect(await capture.stop()).toBeUndefined();
	});
});
