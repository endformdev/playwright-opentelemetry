import path from "node:path";
import type { Browser, BrowserContext, test as base } from "@playwright/test";
import type { CapturedApiRequest } from "../shared/api-requests";
import { supportsScreencastScreenshots } from "../shared/screencast-screenshots";
import {
	resolvePlaywrightOpentelemetryConfig,
	type PlaywrightOpentelemetryUseOptions,
} from "../shared/config";
import {
	BrowserContextCapture,
	PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS,
} from "./browser-context-capture";
import { BrowserPageTracker } from "./browser-page-tracker";
import {
	captureApiRequests,
	captureNewApiRequestContexts,
	handOffApiRequests,
	startApiRequestRecording,
} from "./api-request-capture";
import {
	hasPlaywrightOpentelemetryReporter,
	MISSING_PLAYWRIGHT_OPENTELEMETRY_REPORTER_ERROR,
} from "./reporter-config";
import { ScreencastCapture } from "./screencast-capture";
import { handOffScreenshots, shouldCaptureScreenshots } from "./screenshots";
import {
	captureBrowserNewContext,
	handOffStepAttribution,
	StepAttributionCapture,
} from "./step-attribution-capture";
import { runWithTestFetchCapture } from "./test-fetch-capture";
import {
	createTestTraceContext,
	flushFixtureSpans,
	registerExpectedTrace,
	type TestTraceContext,
} from "./trace-context";

type TestTraceInfo = {
	testId: string;
	outputDir: string;
};

type PlaywrightOpentelemetryFixtures = {
	testTraceInfo: TestTraceInfo;
	testTraceContext: TestTraceContext;
	browserPageTracker: BrowserPageTracker;
	stepAttributionCapture: StepAttributionCapture;
	browserContextCapture: BrowserContextCapture;
	screencastCapture: ScreencastCapture | undefined;
};

type PlaywrightOpentelemetryWorkerFixtures = {
	_playwrightOpentelemetryReporterCheck: void;
	_playwrightOpentelemetryApiRequests: void;
	/** Listeners for browsers created by the worker's `browser` fixture. */
	_playwrightOpentelemetryNewBrowsers: Set<(browser: Browser) => void>;
	/** Open browsers created by the worker's `browser` fixture. */
	_playwrightOpentelemetryLiveBrowsers: Set<Browser>;
	/** Listeners for contexts created from the worker's `browser` fixture. */
	_playwrightOpentelemetryNewContexts: Set<(context: BrowserContext) => void>;
	/** Open contexts created from the worker's `browser` fixture (including in `beforeAll`). */
	_playwrightOpentelemetryLiveContexts: Set<BrowserContext>;
};

export function createPlaywrightOtelTest<T extends typeof base>(testBase: T) {
	return testBase.extend<
		PlaywrightOpentelemetryUseOptions & PlaywrightOpentelemetryFixtures,
		PlaywrightOpentelemetryWorkerFixtures
	>({
		playwrightOpentelemetry: [undefined, { option: true }],
		_playwrightOpentelemetryReporterCheck: [
			async ({}, use, workerInfo) => {
				// With attached fixture data the reporter can run later, in
				// `merge-reports`, rather than in this test run.
				const options = workerInfo.project
					.use as PlaywrightOpentelemetryUseOptions;
				if (
					options.playwrightOpentelemetry?.attachFixtureData !== true &&
					!hasPlaywrightOpentelemetryReporter(workerInfo.config.reporter)
				) {
					throw new Error(MISSING_PLAYWRIGHT_OPENTELEMETRY_REPORTER_ERROR);
				}

				await use();
			},
			{ scope: "worker", auto: true },
		],
		// `request`, `page.request`, `context.request` and the contexts of
		// `playwright.request.newContext()` are instances of one class, which
		// is wrapped once per worker. Each test records its own calls.
		_playwrightOpentelemetryApiRequests: [
			async ({ playwright }, use) => {
				captureNewApiRequestContexts(playwright.request);
				await use();
			},
			{ scope: "worker", auto: true },
		],
		_playwrightOpentelemetryNewBrowsers: [
			// oxlint-disable-next-line no-empty-pattern -- Playwright requires an object pattern for fixture dependencies
			async ({}, use) => {
				await use(new Set());
			},
			{ scope: "worker" },
		],
		_playwrightOpentelemetryLiveBrowsers: [
			// oxlint-disable-next-line no-empty-pattern -- Playwright requires an object pattern for fixture dependencies
			async ({}, use) => {
				await use(new Set());
			},
			{ scope: "worker" },
		],
		_playwrightOpentelemetryNewContexts: [
			// oxlint-disable-next-line no-empty-pattern -- Playwright requires an object pattern for fixture dependencies
			async ({}, use) => {
				await use(new Set());
			},
			{ scope: "worker" },
		],
		_playwrightOpentelemetryLiveContexts: [
			// oxlint-disable-next-line no-empty-pattern -- Playwright requires an object pattern for fixture dependencies
			async ({}, use) => {
				await use(new Set());
			},
			{ scope: "worker" },
		],
		// Tests can create contexts with `browser.newContext()` instead of using
		// the `context` fixture. Browser's "context" event (public since
		// Playwright 1.60) reports them to screenshot and browser event capture,
		// and makes sure calls on their `request` are recorded.
		browser: [
			async (
				{
					browser,
					_playwrightOpentelemetryNewBrowsers,
					_playwrightOpentelemetryLiveBrowsers,
					_playwrightOpentelemetryNewContexts,
					_playwrightOpentelemetryLiveContexts,
				},
				use,
			) => {
				captureBrowserNewContext(browser);
				_playwrightOpentelemetryLiveBrowsers.add(browser);
				for (const listener of _playwrightOpentelemetryNewBrowsers) {
					listener(browser);
				}
				const trackLiveContext = (context: BrowserContext) => {
					if (_playwrightOpentelemetryLiveContexts.has(context)) {
						return;
					}
					_playwrightOpentelemetryLiveContexts.add(context);
					context.once("close", () => {
						_playwrightOpentelemetryLiveContexts.delete(context);
					});
				};
				for (const context of browser.contexts()) {
					captureApiRequests(context.request);
					trackLiveContext(context);
				}
				const onContext = (context: BrowserContext) => {
					captureApiRequests(context.request);
					trackLiveContext(context);
					for (const listener of _playwrightOpentelemetryNewContexts) {
						listener(context);
					}
				};
				browser.on("context", onContext);
				await use(browser);
				browser.off("context", onContext);
				_playwrightOpentelemetryLiveBrowsers.delete(browser);
				_playwrightOpentelemetryLiveContexts.clear();
			},
			{ scope: "worker" },
		],
		testTraceInfo: [
			// oxlint-disable-next-line no-unused-vars -- Playwright fails if the fixture dependency is omitted
			async ({ playwright }, use, testInfo) => {
				// Use the "global" / project output dir, not the test specific output dir
				const outputDir = path.dirname(testInfo.outputDir);
				await use({
					testId: testInfo.testId,
					outputDir,
				});
			},
			{ auto: true },
		],
		testTraceContext: [
			async ({ playwrightOpentelemetry, trace }, use, testInfo) => {
				const config = resolvePlaywrightOpentelemetryConfig(
					playwrightOpentelemetry,
				);
				const traceContext = await createTestTraceContext(testInfo, config);
				const apiRequests = startApiRequestRecording({
					rootDir: testInfo.config.rootDir,
					traceId: config.propagateTraceHeaders
						? traceContext.traceId
						: undefined,
				});
				// Downstream services batch their exports, so their spans reach the
				// Trace API well after this marker. Don't make the test wait for it.
				const registration = registerExpectedTrace(traceContext, config, {
					trace,
					testInfo,
				});
				let requests: CapturedApiRequest[];
				try {
					await runWithTestFetchCapture(traceContext, () => use(traceContext), {
						propagateTraceHeaders: config.propagateTraceHeaders,
					});
				} finally {
					requests = apiRequests.stop();
				}
				await registration;
				await flushFixtureSpans(traceContext, config, {
					trace,
					testInfo,
				});
				await handOffApiRequests(requests, config, { trace, testInfo });
			},
			{ auto: true },
		],
		browserPageTracker: [
			async ({ testTraceContext }, use) => {
				const tracker = new BrowserPageTracker(testTraceContext);
				await use(tracker);
				tracker.finishAll();
			},
			{ auto: true },
		],
		stepAttributionCapture: [
			async (
				{
					playwrightOpentelemetry,
					trace,
					browserPageTracker,
					_playwrightOpentelemetryNewBrowsers: newBrowsers,
					_playwrightOpentelemetryLiveBrowsers: liveBrowsers,
					_playwrightOpentelemetryNewContexts: newContexts,
					_playwrightOpentelemetryLiveContexts: liveContexts,
				},
				use,
				testInfo,
			) => {
				const config = resolvePlaywrightOpentelemetryConfig(
					playwrightOpentelemetry,
				);
				const capture = new StepAttributionCapture({
					rootDir: testInfo.config.rootDir,
					browserPageTracker,
					onContextDiscovered: (context) => {
						// Pure JS wrapper for Playwright < 1.60 where `browser.on("context")` is unavailable.
						captureApiRequests(context.request);
					},
				});
				const addBrowser = (browser: Browser) => {
					capture.addBrowser(browser);
				};
				const addContext = (context: BrowserContext) => {
					capture.addContext(context);
				};
				newBrowsers.add(addBrowser);
				newContexts.add(addContext);
				for (const browser of liveBrowsers) {
					capture.addBrowser(browser);
				}
				for (const context of liveContexts) {
					capture.addContext(context);
				}
				try {
					await use(capture);
				} finally {
					newBrowsers.delete(addBrowser);
					newContexts.delete(addContext);
					const handoff = capture.stop();
					await handOffStepAttribution(handoff, config, { trace, testInfo });
				}
			},
			{ auto: true },
		],
		browserContextCapture: [
			async (
				{
					playwrightOpentelemetry,
					testTraceContext,
					browserPageTracker,
					_playwrightOpentelemetryNewContexts: newContexts,
					_playwrightOpentelemetryLiveContexts: liveContexts,
				},
				use,
			) => {
				const config = resolvePlaywrightOpentelemetryConfig(
					playwrightOpentelemetry,
				);
				const capture = new BrowserContextCapture(
					testTraceContext,
					browserPageTracker,
					{ propagateTraceHeaders: config.propagateTraceHeaders },
				);
				const addContext = (context: BrowserContext) => {
					void capture.addContext(context);
				};
				newContexts.add(addContext);
				// Attach to any contexts already open on the worker's browser (for
				// example created in `beforeAll` or a worker-scoped fixture).
				await Promise.all(
					Array.from(liveContexts, (context) => capture.addContext(context)),
				);
				try {
					await use(capture);
				} finally {
					newContexts.delete(addContext);
					await capture.stop(PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS);
				}
			},
			{ auto: true },
		],
		screencastCapture: [
			async (
				{
					playwright,
					playwrightOpentelemetry,
					trace,
					browserPageTracker,
					_playwrightOpentelemetryNewContexts: newContexts,
				},
				use,
				testInfo,
			) => {
				const config = resolvePlaywrightOpentelemetryConfig(
					playwrightOpentelemetry,
				);
				// On older Playwright versions the reporter reads screenshots from
				// Playwright's trace.zip instead.
				if (
					!supportsScreencastScreenshots(testInfo.config.version) ||
					!shouldCaptureScreenshots(config, { trace, testInfo })
				) {
					await use(undefined);
					return;
				}

				let capture: ScreencastCapture;
				try {
					capture = await ScreencastCapture.start({
						playwright,
						pageIdFor: (page) => browserPageTracker.pageIdFor(page),
					});
				} catch (error) {
					console.warn(`Failed to start screenshot capture: ${error}`);
					await use(undefined);
					return;
				}
				const addContext = (context: BrowserContext) =>
					capture.addContext(context);
				newContexts.add(addContext);
				try {
					await use(capture);
				} finally {
					newContexts.delete(addContext);
				}
				await handOffScreenshots(capture, config, { trace, testInfo });
			},
			{ auto: true },
		],
		context: async (
			{
				context,
				stepAttributionCapture,
				browserContextCapture,
				screencastCapture,
			},
			use,
		) => {
			stepAttributionCapture.setDefaultContext(context);
			screencastCapture?.addContext(context);
			// Before Playwright 1.60 the browser doesn't report its contexts.
			captureApiRequests(context.request);
			await browserContextCapture.addContext(context);

			try {
				await use(context);
			} finally {
				await browserContextCapture.flushAndDetachContext(
					context,
					PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS,
				);
			}
		},
	});
}
