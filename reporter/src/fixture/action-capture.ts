import type {
	APIRequestContext,
	Browser,
	BrowserContext,
} from "@playwright/test";
import type {
	ActionBox,
	ActionPoint,
	ActionsFile,
	RecordedAction,
} from "../shared/screenshots-zip";
import type { StepAttributionLocation } from "../shared/step-attribution";

/** How long stopping waits for post-call element measurements still in flight */
const SETTLE_TIMEOUT_MS = 500;

/**
 * An element handle kept from `onBeforeInputAction` until `onAfterCall` so
 * non-pointer actions (`fill`, `selectOption`, `press`, ...) can be measured
 * once after focus-scroll and in main-viewport coordinates.
 */
export interface ActionElement {
	/** Its box in the page's main viewport, or null when it has none */
	measure(): Promise<ActionBox | null>;
	release(): void;
}

/** Playwright server call methods whose `params.key` is a keyboard key or chord. */
const KEY_METHODS = new Set([
	"press",
	"keyboardPress",
	"keyboardDown",
	"keyboardUp",
]);

/** Modifier names as Playwright accepts them, normalized to their base modifier. */
const MODIFIER_NAMES: Record<string, string> = {
	Control: "Control",
	ControlLeft: "Control",
	ControlRight: "Control",
	Meta: "Meta",
	MetaLeft: "Meta",
	MetaRight: "Meta",
	Alt: "Alt",
	AltLeft: "Alt",
	AltRight: "Alt",
	Shift: "Shift",
	ShiftLeft: "Shift",
	ShiftRight: "Shift",
};

export interface ActionInputEvent {
	callId: string;
	pageId: string;
	method: string;
	point?: ActionPoint;
	box?: ActionBox;
	/** The box from Playwright is relative to an iframe, not the main viewport */
	boxInChildFrame?: boolean;
	/** Only provided for non-pointer element actions that need one post-call measure */
	element?: ActionElement;
	/** The key or chord pressed, such as "Enter", "Tab", or "Meta+K" */
	key?: string;
}

interface OpenCall {
	id: string;
	pageId: string;
	method: string;
	start: number;
	end?: number;
	failed: boolean;
	point?: ActionPoint;
	box?: ActionBox;
	boxInChildFrame: boolean;
	/** Source point of a drag, captured on the first input before the drop target */
	firstPoint?: ActionPoint;
	/** Key or chord pressed for keyboard and element press actions */
	key?: string;
	/** Modifiers explicitly present in a `press`/`keyboardPress` chord that Playwright releases on completion */
	releasedModifiers?: string[];
	inputCount: number;
	element?: ActionElement;
}

/**
 * Records what each input action did and when it ran, from its first input
 * (`start`) to the end of its call (`end`). Nothing here blocks Playwright's
 * calls.
 */
export class ActionRecorder {
	private readonly open = new Map<string, OpenCall>();
	private readonly ended: OpenCall[] = [];
	private readonly pending = new Set<Promise<void>>();
	/** Modifiers currently held down via `keyboard.down` on each page */
	private readonly heldModifiers = new Map<string, string[]>();
	private stopped = false;

	constructor(private readonly now: () => number = () => Date.now()) {}

	/** Playwright is about to send input for a call; fires again on each retry. */
	input(event: ActionInputEvent): void {
		if (this.stopped) {
			event.element?.release();
			return;
		}
		if (event.method === "keyboardUp") {
			event.element?.release();
			if (event.key) {
				this.releaseModifier(event.pageId, event.key);
			}
			return;
		}
		if (event.method === "keyboardDown" && event.key) {
			const modifier = modifierOf(event.key);
			if (modifier) {
				event.element?.release();
				this.holdModifier(event.pageId, modifier);
				return;
			}
		}

		const key = event.key
			? combineHeldModifiers(this.heldModifiers.get(event.pageId), event.key)
			: undefined;
		const releasedModifiers =
			event.key &&
			(event.method === "press" || event.method === "keyboardPress")
				? modifiersInChord(event.key)
				: undefined;
		if (!event.point && !event.box && !event.element && !key) {
			return;
		}

		let call = this.open.get(event.callId);
		if (!call) {
			call = {
				id: event.callId,
				pageId: event.pageId,
				method: event.method,
				// Not when the call began: it may wait a long time for its element,
				// and nothing has happened where its input lands until it's sent.
				start: this.now(),
				failed: false,
				boxInChildFrame: false,
				inputCount: 0,
			};
			this.open.set(event.callId, call);
		} else {
			// Earlier retry or source end of a drag: release the previous handle.
			call.element?.release();
			call.element = undefined;
		}

		const point = event.point ? roundPoint(event.point) : undefined;
		const box = event.box ? roundBox(event.box) : undefined;
		if (call.inputCount === 0 && point) {
			call.firstPoint = point;
		}
		call.inputCount += 1;
		call.point = point;
		call.box = box;
		call.boxInChildFrame = event.boxInChildFrame === true;
		call.key = key;
		call.releasedModifiers = releasedModifiers;
		call.element = event.element;
	}

	private holdModifier(pageId: string, modifier: string): void {
		const held = this.heldModifiers.get(pageId);
		if (!held) {
			this.heldModifiers.set(pageId, [modifier]);
		} else if (!held.includes(modifier)) {
			held.push(modifier);
		}
	}

	private releaseModifier(pageId: string, key: string): void {
		const modifier = modifierOf(key);
		if (!modifier) {
			return;
		}
		const held = this.heldModifiers.get(pageId);
		if (!held) {
			return;
		}
		const next = held.filter((item) => item !== modifier);
		if (next.length === 0) {
			this.heldModifiers.delete(pageId);
		} else {
			this.heldModifiers.set(pageId, next);
		}
	}

	callEnded(callId: string, failed: boolean): void {
		const call = this.open.get(callId);
		if (!call || this.stopped) {
			return;
		}
		this.open.delete(callId);
		call.end = Math.max(call.start, this.now());
		call.failed = failed;
		this.ended.push(call);

		if (!failed && call.releasedModifiers) {
			for (const modifier of call.releasedModifiers) {
				this.releaseModifier(call.pageId, modifier);
			}
		}

		const element = call.element;
		call.element = undefined;
		if (!element) {
			return;
		}
		// Non-pointer actions (`fill`, `press`, ...) fire `onBeforeInputAction`
		// before focusing (which can scroll) and with iframe-local boxes. Measure
		// once now that the call has finished, then release the handle.
		const measure = element
			.measure()
			.then(
				(box) => {
					if (box) {
						call.box = roundBox(box);
						call.boxInChildFrame = false;
					}
				},
				() => {
					// The element or page may already be gone; keep the fallback box.
				},
			)
			.finally(() => {
				element.release();
				this.pending.delete(measure);
			});
		this.pending.add(measure);
	}

	/**
	 * Stops recording and returns the actions of completed calls, ordered by
	 * start time.
	 */
	async finish(): Promise<RecordedAction[]> {
		this.stopped = true;
		for (const call of this.open.values()) {
			call.element?.release();
			call.element = undefined;
		}
		this.open.clear();
		this.heldModifiers.clear();

		if (this.pending.size > 0) {
			let timeout: NodeJS.Timeout | undefined;
			await Promise.race([
				Promise.all(this.pending),
				new Promise<void>((resolve) => {
					timeout = setTimeout(resolve, SETTLE_TIMEOUT_MS);
					timeout.unref();
				}),
			]);
			clearTimeout(timeout);
		}

		return this.ended
			.flatMap((call) => toRecordedAction(call) ?? [])
			.sort((a, b) => a.start - b.start);
	}
}

function toRecordedAction(call: OpenCall): RecordedAction | undefined {
	if (call.end === undefined) {
		return undefined;
	}
	const box = call.boxInChildFrame ? undefined : call.box;
	if (!call.point && !box && !call.key) {
		return undefined;
	}
	const dragFrom =
		call.method === "dragAndDrop" && call.inputCount > 1 && call.point
			? call.firstPoint
			: undefined;
	return {
		pageId: call.pageId,
		start: call.start,
		end: call.end,
		method: call.method,
		...(call.point ? { point: call.point } : {}),
		...(box ? { box } : {}),
		...(dragFrom ? { dragFrom } : {}),
		...(call.key ? { key: call.key } : {}),
		...(call.failed ? { failed: true } : {}),
	};
}

/** A call as Playwright's server instrumentation reports it. */
export interface ServerCall {
	id: string;
	/** Playwright server object type (`Page`, `Frame`, `BrowserContext`, ...). */
	type?: string;
	method: string;
	/** Not one the test made, such as this fixture's own screencast calls */
	internal: boolean;
	failed: boolean;
	sdkObject: ServerObject;
	/** Where pointer input lands, in the main viewport */
	point?: ActionPoint;
	/** The element's box, from Playwright 1.63 also for non-pointer input */
	box?: ActionBox;
	/** The normalized key or chord for keyboard/press calls */
	key?: string;
	/** User call site reported in Playwright's call metadata */
	location?: StepAttributionLocation;
	/** Created context guid reported in `onAfterCall` for `Browser.newContext` */
	resultContextGuid?: string;
	/** Created page guid reported in `onAfterCall` for `BrowserContext.newPage` */
	resultPageGuid?: string;
}

export interface ServerObject {
	attribution: {
		browser?: unknown;
		context?: { guid?: unknown };
		page?: { guid?: unknown; mainFrame?: unknown };
		frame?: unknown;
	};
	evaluateHandle?: unknown;
	boundingBox?: unknown;
}

/**
 * Reads the arguments Playwright's server instrumentation gives its listeners:
 *
 * - since 1.63: `(progress, sdkObject, point?, box?)`
 * - 1.61 and 1.62: `(sdkObject, metadata, point?, box?)`
 *
 * Older versions never get here: screenshots, and so actions, need 1.61.
 * Returns undefined for any other shape.
 */
export function parseServerCall(
	args: unknown[],
	platform: string = process.platform,
): ServerCall | undefined {
	const [first, second, pointArg, boxArg] = args;
	// Only an SDK object has an attribution; a progress or metadata doesn't.
	const sdkObjectFirst = isRecord(first) && isRecord(first.attribution);
	const sdkObject = sdkObjectFirst ? first : second;
	const metadata = sdkObjectFirst
		? second
		: isRecord(first)
			? first.metadata
			: undefined;
	if (
		!isRecord(metadata) ||
		typeof metadata.id !== "string" ||
		typeof metadata.method !== "string" ||
		!isRecord(sdkObject) ||
		!isRecord(sdkObject.attribution)
	) {
		return undefined;
	}
	const key =
		KEY_METHODS.has(metadata.method) &&
		isRecord(metadata.params) &&
		typeof metadata.params.key === "string"
			? normalizeActionKey(metadata.params.key, platform)
			: undefined;
	const type = typeof metadata.type === "string" ? metadata.type : undefined;
	const location = parseCallLocation(metadata.location);
	const resultContextGuid = parseResultObjectGuid(metadata.result, "context");
	const resultPageGuid = parseResultObjectGuid(metadata.result, "page");
	return {
		id: metadata.id,
		...(type ? { type } : {}),
		method: metadata.method,
		internal: metadata.internal === true,
		failed: metadata.error !== undefined && metadata.error !== null,
		sdkObject: sdkObject as unknown as ServerObject,
		point: parsePoint(pointArg),
		box: parseBox(boxArg),
		...(key ? { key } : {}),
		...(location ? { location } : {}),
		...(resultContextGuid ? { resultContextGuid } : {}),
		...(resultPageGuid ? { resultPageGuid } : {}),
	};
}

export type ServerListener = Partial<
	Record<
		"onBeforeCall" | "onBeforeInputAction" | "onAfterCall",
		(...args: unknown[]) => Promise<void>
	>
>;

export interface ServerInstrumentation {
	addListener(listener: ServerListener, context: unknown): void;
	removeListener(listener: ServerListener): void;
}

/** Playwright awaits its listeners in turn, so none of them may take time. */
const DONE = Promise.resolve();

/** Minimal progress shim for Playwright's server `ElementHandle.boundingBox`. */
const NO_PROGRESS = {
	timeout: 0,
	deadline: 0,
	metadata: {},
	signal: new AbortController().signal,
	disableTimeout() {},
	log() {},
	setAllowConcurrentOrNestedRaces() {},
	race<T>(promise: Promise<T> | Promise<T>[]): Promise<T> {
		return Array.isArray(promise) ? Promise.race(promise) : promise;
	},
	wait(timeout: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, timeout));
	},
};

/**
 * Records where a test's actions landed on its pages: the point clicked, the
 * element filled. Playwright's server works that out for every action and
 * notifies its instrumentation listeners just before sending the input.
 * In `@playwright/test` the server runs in the test's own process, so the
 * fixture listens in without making any call wait. With a remote browser there
 * is no in-process server and nothing is recorded.
 */
export class ActionCapture {
	private readonly recorder = new ActionRecorder();
	private readonly listeners: Array<{
		instrumentation: ServerInstrumentation;
		listener: ServerListener;
	}> = [];
	private stopped = false;
	private unsupported = false;

	/**
	 * @param pageIdFor The `browser.page.id` of the page with a Playwright guid,
	 * or undefined for a page that isn't being captured.
	 */
	constructor(
		private readonly pageIdFor: (pageGuid: string) => string | undefined,
	) {}

	addContext(context: BrowserContext): void {
		if (this.stopped || this.unsupported) {
			return;
		}
		try {
			const instrumentation = serverInstrumentationOf(context);
			if (!instrumentation) {
				// A remote browser, or a Playwright that doesn't expose it: the
				// trace just has no actions to highlight.
				return;
			}
			const listener = this.createListener();
			instrumentation.server.addListener(listener, instrumentation.context);
			this.listeners.push({
				instrumentation: instrumentation.server,
				listener,
			});
		} catch {
			// Actions are an extra; the test and its screenshots carry on.
		}
	}

	/**
	 * Stops recording. Undefined when nothing could be recorded, as opposed to a
	 * test that did nothing to its pages.
	 */
	async stop(): Promise<ActionsFile | undefined> {
		this.stopped = true;
		const listened = this.listeners.length > 0;
		this.removeListeners();
		const actions = await this.recorder.finish();
		return listened && !this.unsupported ? { version: 1, actions } : undefined;
	}

	private removeListeners(): void {
		for (const { instrumentation, listener } of this.listeners.splice(0)) {
			try {
				instrumentation.removeListener(listener);
			} catch {
				// The browser may already be gone.
			}
		}
	}

	private createListener(): ServerListener {
		const listen =
			(handle: (call: ServerCall) => void) =>
			(...args: unknown[]): Promise<void> => {
				try {
					const call = parseServerCall(args);
					if (call) {
						handle(call);
					} else {
						this.giveUp();
					}
				} catch {
					// Never let a test fail or wait over this.
				}
				return DONE;
			};
		return {
			onBeforeInputAction: listen((call) => {
				this.recordInput(call);
			}),
			onAfterCall: listen((call) => {
				this.recorder.callEnded(call.id, call.failed);
			}),
		};
	}

	private recordInput(call: ServerCall): void {
		const pageId = this.pageIdOf(call);
		if (!pageId || call.internal) {
			return;
		}
		const { point, box, key } = call;
		// Before 1.63 non-pointer element input (`fill`, `press`, ...) comes
		// without a box; the element is measured when the call ends instead.
		const element = point ? undefined : elementOf(call.sdkObject);
		// Typed-text input without an element (`keyboard.type`, `insertText`) has
		// nothing safe to draw.
		if (!point && !box && !element && !key) {
			return;
		}
		this.recorder.input({
			callId: call.id,
			pageId,
			method: call.method,
			point,
			box,
			// Pointer input is already measured in the main viewport after scroll;
			// non-pointer element input (`fill`, `press`, ...) is measured once at
			// `onAfterCall` so focus-scroll and iframe offsets are accounted for.
			boxInChildFrame: !point && !isInMainFrame(call.sdkObject),
			element,
			key,
		});
	}

	private pageIdOf(call: ServerCall): string | undefined {
		const guid = call.sdkObject.attribution.page?.guid;
		return typeof guid === "string" ? this.pageIdFor(guid) : undefined;
	}

	/**
	 * A Playwright that reports its calls in a shape we don't know. Actions are
	 * an extra, so the trace just goes without them.
	 */
	private giveUp(): void {
		if (this.unsupported) {
			return;
		}
		this.unsupported = true;
		this.removeListeners();
	}
}

/**
 * The server's instrumentation and its object for a context. Only an
 * in-process Playwright can hand over its server objects.
 */
export function serverInstrumentationOf(
	context: BrowserContext | APIRequestContext,
): { server: ServerInstrumentation; context: unknown } | undefined {
	const found = serverObjectInstrumentationOf(context);
	return found ? { server: found.server, context: found.object } : undefined;
}

/**
 * The server's instrumentation and its object for a browser. Only an
 * in-process Playwright can hand over its server objects.
 */
export function serverBrowserInstrumentationOf(
	browser: Browser,
): { server: ServerInstrumentation; browser: unknown } | undefined {
	const found = serverObjectInstrumentationOf(browser);
	return found ? { server: found.server, browser: found.object } : undefined;
}

function serverObjectInstrumentationOf(
	target: unknown,
): { server: ServerInstrumentation; object: unknown } | undefined {
	const toImpl = (
		target as {
			_connection?: { toImpl?: (object: unknown) => unknown };
		} | null
	)?._connection?.toImpl;
	if (typeof toImpl !== "function") {
		return undefined;
	}
	const serverObject = toImpl(target);
	const instrumentation = isRecord(serverObject)
		? serverObject.instrumentation
		: undefined;
	if (
		!isRecord(instrumentation) ||
		typeof instrumentation.addListener !== "function" ||
		typeof instrumentation.removeListener !== "function"
	) {
		return undefined;
	}
	return {
		server: instrumentation as unknown as ServerInstrumentation,
		object: serverObject,
	};
}

function isInMainFrame(sdkObject: ServerObject): boolean {
	const { page, frame } = sdkObject.attribution;
	if (!frame || typeof page?.mainFrame !== "function") {
		return false;
	}
	return page.mainFrame() === frame;
}

/**
 * Runs in the page. Playwright disposes its own handle when a call ends, so
 * this clones it until we take our single post-call measurement.
 */
const keepElement = (element: unknown) => element;

function elementOf(sdkObject: ServerObject): ActionElement | undefined {
	const { evaluateHandle, boundingBox } = sdkObject;
	if (
		typeof evaluateHandle !== "function" ||
		typeof boundingBox !== "function"
	) {
		return undefined;
	}

	type Handle = {
		boundingBox(progress: unknown): Promise<unknown>;
		dispose?(): void;
	};
	let kept: Promise<Handle>;
	try {
		kept = Promise.resolve(evaluateHandle.call(sdkObject, keepElement));
	} catch {
		return undefined;
	}
	// The page can go away at any moment.
	kept.catch(() => {});
	return {
		measure: async () =>
			parseBox(await (await kept).boundingBox(NO_PROGRESS)) ?? null,
		release: () => {
			void kept.then(
				(handle) => handle.dispose?.(),
				() => {},
			);
		},
	};
}

function roundPoint(point: ActionPoint): ActionPoint {
	return { x: round(point.x), y: round(point.y) };
}

function roundBox(box: ActionBox): ActionBox {
	return {
		x: round(box.x),
		y: round(box.y),
		width: round(box.width),
		height: round(box.height),
	};
}

function round(value: number): number {
	return Math.round(value * 100) / 100;
}

function parsePoint(value: unknown): ActionPoint | undefined {
	return isRecord(value) && isFiniteNumber(value.x) && isFiniteNumber(value.y)
		? { x: value.x, y: value.y }
		: undefined;
}

function parseBox(value: unknown): ActionBox | undefined {
	return isRecord(value) &&
		isFiniteNumber(value.x) &&
		isFiniteNumber(value.y) &&
		isFiniteNumber(value.width) &&
		isFiniteNumber(value.height)
		? { x: value.x, y: value.y, width: value.width, height: value.height }
		: undefined;
}

function parseCallLocation(
	value: unknown,
): StepAttributionLocation | undefined {
	if (
		!isRecord(value) ||
		typeof value.file !== "string" ||
		!isFiniteNumber(value.line) ||
		!isFiniteNumber(value.column)
	) {
		return undefined;
	}
	return { file: value.file, line: value.line, column: value.column };
}

function parseResultObjectGuid(
	result: unknown,
	key: "context" | "page",
): string | undefined {
	if (!isRecord(result) || !isRecord(result[key])) {
		return undefined;
	}
	const value = result[key];
	if (typeof value.guid === "string" && value.guid.length > 0) {
		return value.guid;
	}
	if (typeof value._guid === "string" && value._guid.length > 0) {
		return value._guid;
	}
	if (
		isRecord(value._object) &&
		typeof value._object.guid === "string" &&
		value._object.guid.length > 0
	) {
		return value._object.guid;
	}
	return undefined;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Splits a Playwright key chord like `"ControlOrMeta+Shift+K"` or `"Control++"`
 * using the same rule as Playwright's `Keyboard.press`.
 */
function splitKeyChord(rawKey: string): string[] {
	const tokens: string[] = [];
	let current = "";
	for (const char of rawKey) {
		if (char === "+" && current) {
			tokens.push(current);
			current = "";
		} else {
			current += char;
		}
	}
	if (current) {
		tokens.push(current);
	}
	return tokens;
}

/**
 * Normalizes a Playwright key string into what the browser actually received:
 * resolves `ControlOrMeta` for the host platform, maps sided modifiers to their
 * base name, and turns a literal space into `"Space"`.
 */
export function normalizeActionKey(
	rawKey: string,
	platform: string = process.platform,
): string | undefined {
	if (rawKey.length === 0) {
		return undefined;
	}
	const tokens = splitKeyChord(rawKey).map((token) => {
		if (token === "ControlOrMeta") {
			return platform === "darwin" ? "Meta" : "Control";
		}
		if (token === " ") {
			return "Space";
		}
		return MODIFIER_NAMES[token] ?? token;
	});
	return tokens.length > 0 ? tokens.join("+") : undefined;
}

function modifierOf(key: string): string | undefined {
	return MODIFIER_NAMES[key];
}

function modifiersInChord(key: string): string[] | undefined {
	const modifiers: string[] = [];
	for (const token of splitKeyChord(key)) {
		const modifier = modifierOf(token);
		if (modifier && !modifiers.includes(modifier)) {
			modifiers.push(modifier);
		}
	}
	return modifiers.length > 0 ? modifiers : undefined;
}

function combineHeldModifiers(
	held: readonly string[] | undefined,
	key: string,
): string {
	if (!held || held.length === 0) {
		return key;
	}
	const existing = new Set(splitKeyChord(key));
	const prefix = held.filter((modifier) => !existing.has(modifier));
	return prefix.length > 0 ? `${prefix.join("+")}+${key}` : key;
}
