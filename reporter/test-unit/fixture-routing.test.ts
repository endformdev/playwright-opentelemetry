import { test as base, type BrowserContext } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";
import { BrowserContextCapture } from "../src/fixture/browser-context-capture";
import type { BrowserPageTracker } from "../src/fixture/browser-page-tracker";
import { createPlaywrightOtelTest } from "../src/fixture/playwright-opentelemetry-fixture";
import type { StepAttributionCapture } from "../src/fixture/step-attribution-capture";
import type { TestTraceContext } from "../src/fixture/trace-context";
import type { PlaywrightOpentelemetryConfig } from "../src/shared/config";

type BrowserContextCaptureFixture = (
	options: {
		playwrightOpentelemetry: PlaywrightOpentelemetryConfig;
		testTraceContext: TestTraceContext;
		browserPageTracker: BrowserPageTracker;
		_playwrightOpentelemetryNewContexts: Set<(context: BrowserContext) => void>;
		_playwrightOpentelemetryLiveContexts: Set<BrowserContext>;
	},
	use: (capture: BrowserContextCapture) => Promise<void>,
) => Promise<void>;

type ContextFixture = (
	options: {
		context: BrowserContext;
		stepAttributionCapture: StepAttributionCapture;
		browserContextCapture: BrowserContextCapture;
		screencastCapture: undefined;
	},
	use: (context: BrowserContext) => Promise<void>,
) => Promise<void>;

describe("browser context routing", () => {
	it.each([false, true, undefined])(
		"only installs the propagation route when enabled (propagateTraceHeaders: %s)",
		async (propagateTraceHeaders) => {
			const { browserContextCaptureFixture, contextFixture } = getFixtures();

			const context = {
				on: vi.fn(),
				off: vi.fn(),
				route: vi.fn(),
				unroute: vi.fn(),
				pages: vi.fn(() => []),
			};
			const newContexts = new Set<(context: BrowserContext) => void>();
			const use = vi.fn(async (providedContext) => {
				expect(providedContext).toBe(context);
				expect(context.on).toHaveBeenCalledWith(
					"request",
					expect.any(Function),
				);
				expect(context.on).toHaveBeenCalledWith(
					"response",
					expect.any(Function),
				);
				if (propagateTraceHeaders === false) {
					expect(context.route).not.toHaveBeenCalled();
				} else {
					expect(context.route).toHaveBeenCalledExactlyOnceWith(
						"**",
						expect.any(Function),
					);
				}
			});

			const stepAttributionCapture = {
				setDefaultContext: vi.fn(),
			} as unknown as StepAttributionCapture;

			await browserContextCaptureFixture(
				{
					playwrightOpentelemetry: { propagateTraceHeaders },
					testTraceContext: {} as TestTraceContext,
					browserPageTracker: createMockBrowserPageTracker(),
					_playwrightOpentelemetryNewContexts: newContexts,
					_playwrightOpentelemetryLiveContexts: new Set(),
				},
				async (browserContextCapture) => {
					await contextFixture(
						{
							context: context as unknown as BrowserContext,
							stepAttributionCapture,
							browserContextCapture,
							screencastCapture: undefined,
						},
						use,
					);
				},
			);

			expect(use).toHaveBeenCalledOnce();
			expect(newContexts.size).toBe(0);
			const requestCall = context.on.mock.calls.find(
				([event]) => event === "request",
			);
			expect(context.off).toHaveBeenCalledWith("request", requestCall?.[1]);
		},
	);

	it("deduplicates context setup and still awaits route registration when browser.on('context') fires first", async () => {
		const { browserContextCaptureFixture, contextFixture } = getFixtures();
		let resolveRoute!: () => void;
		const routePromise = new Promise<void>((resolve) => {
			resolveRoute = resolve;
		});

		const context = {
			on: vi.fn(),
			off: vi.fn(),
			route: vi.fn(() => routePromise),
			unroute: vi.fn(),
			pages: vi.fn(() => []),
		};
		const newContexts = new Set<(context: BrowserContext) => void>();
		let contextYielded = false;

		const stepAttributionCapture = {
			setDefaultContext: vi.fn(),
		} as unknown as StepAttributionCapture;

		await browserContextCaptureFixture(
			{
				playwrightOpentelemetry: { propagateTraceHeaders: true },
				testTraceContext: {} as TestTraceContext,
				browserPageTracker: createMockBrowserPageTracker(),
				_playwrightOpentelemetryNewContexts: newContexts,
				_playwrightOpentelemetryLiveContexts: new Set(),
			},
			async (browserContextCapture) => {
				// Simulate Playwright >= 1.60 firing browser.on("context") before the
				// `context` fixture body runs.
				for (const listener of newContexts) {
					listener(context as unknown as BrowserContext);
				}

				const fixtureRun = contextFixture(
					{
						context: context as unknown as BrowserContext,
						stepAttributionCapture,
						browserContextCapture,
						screencastCapture: undefined,
					},
					async () => {
						contextYielded = true;
					},
				);

				await Promise.resolve();
				await Promise.resolve();
				expect(contextYielded).toBe(false);
				expect(context.route).toHaveBeenCalledOnce();

				resolveRoute();
				await fixtureRun;
				expect(contextYielded).toBe(true);
				expect(context.route).toHaveBeenCalledOnce();
			},
		);
	});

	it("attaches to pre-existing live contexts (e.g. beforeAll) and unroutes them on teardown", async () => {
		const { browserContextCaptureFixture } = getFixtures();
		const sharedContext = {
			on: vi.fn(),
			off: vi.fn(),
			route: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
			unroute: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
			pages: vi.fn(() => []),
		};
		const liveContexts = new Set<BrowserContext>([
			sharedContext as unknown as BrowserContext,
		]);

		await browserContextCaptureFixture(
			{
				playwrightOpentelemetry: { propagateTraceHeaders: true },
				testTraceContext: {} as TestTraceContext,
				browserPageTracker: createMockBrowserPageTracker(),
				_playwrightOpentelemetryNewContexts: new Set(),
				_playwrightOpentelemetryLiveContexts: liveContexts,
			},
			async () => {
				expect(sharedContext.on).toHaveBeenCalledWith(
					"request",
					expect.any(Function),
				);
				expect(sharedContext.route).toHaveBeenCalledExactlyOnceWith(
					"**",
					expect.any(Function),
				);
			},
		);

		expect(sharedContext.off).toHaveBeenCalledWith(
			"request",
			expect.any(Function),
		);
		expect(sharedContext.unroute).toHaveBeenCalledExactlyOnceWith(
			"**",
			sharedContext.route.mock.calls[0][1],
		);
	});
});

function createMockBrowserPageTracker(): BrowserPageTracker {
	return {
		registerContext: vi.fn(() => "ctx-0"),
	} as unknown as BrowserPageTracker;
}

function getFixtures(): {
	browserContextCaptureFixture: BrowserContextCaptureFixture;
	contextFixture: ContextFixture;
} {
	const extend = vi.spyOn(base, "extend").mockReturnValue(base);
	try {
		createPlaywrightOtelTest(base);
		const fixtures = extend.mock.calls[0][0] as Record<string, unknown>;
		return {
			browserContextCaptureFixture: (
				fixtures.browserContextCapture as unknown[]
			)[0] as BrowserContextCaptureFixture,
			contextFixture: fixtures.context as ContextFixture,
		};
	} finally {
		extend.mockRestore();
	}
}
