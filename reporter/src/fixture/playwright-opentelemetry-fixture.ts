import path from "node:path";
import type {
	BrowserContext,
	Request,
	Response,
	test as base,
} from "@playwright/test";
import type { CapturedApiRequest } from "../shared/api-requests";
import { supportsScreencastScreenshots } from "../shared/screencast-screenshots";
import {
	resolvePlaywrightOpentelemetryConfig,
	type PlaywrightOpentelemetryUseOptions,
} from "../shared/config";
import { BrowserPageTracker } from "./browser-page-tracker";
import {
	propagateRouteTraceHeaders,
	storeRequestTraceContext,
} from "./network-propagator";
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
import { fixtureCaptureRequestResponse } from "./request-response-capture";
import { ScreencastCapture } from "./screencast-capture";
import { handOffScreenshots, shouldCaptureScreenshots } from "./screenshots";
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
	screencastCapture: ScreencastCapture | undefined;
};

type PlaywrightOpentelemetryWorkerFixtures = {
	_playwrightOpentelemetryReporterCheck: void;
	_playwrightOpentelemetryApiRequests: void;
	/** Listeners for contexts created from the worker's `browser` fixture. */
	_playwrightOpentelemetryNewContexts: Set<(context: BrowserContext) => void>;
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
		_playwrightOpentelemetryNewContexts: [
			// oxlint-disable-next-line no-empty-pattern -- Playwright requires an object pattern for fixture dependencies
			async ({}, use) => {
				await use(new Set());
			},
			{ scope: "worker" },
		],
		// Tests can create contexts with `browser.newContext()` instead of using
		// the `context` fixture. Browser's "context" event (public since
		// Playwright 1.60) reports them to the screenshot capture, and makes
		// sure calls on their `request` are recorded.
		browser: [
			async ({ browser, _playwrightOpentelemetryNewContexts }, use) => {
				const onContext = (context: BrowserContext) => {
					captureApiRequests(context.request);
					for (const listener of _playwrightOpentelemetryNewContexts) {
						listener(context);
					}
				};
				browser.on("context", onContext);
				await use(browser);
				browser.off("context", onContext);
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
				playwrightOpentelemetry,
				testTraceContext,
				browserPageTracker,
				screencastCapture,
			},
			use,
		) => {
			const config = resolvePlaywrightOpentelemetryConfig(
				playwrightOpentelemetry,
			);
			screencastCapture?.addContext(context);
			// Before Playwright 1.60 the browser doesn't report its contexts.
			captureApiRequests(context.request);
			const captureRequest = (request: Request) => {
				browserPageTracker.startDocumentNavigation(request);
				const networkParent = browserPageTracker.getNetworkParent(request);
				storeRequestTraceContext({
					request,
					traceContext: testTraceContext,
					parentSpanId: networkParent.spanId,
					routeAssociation: networkParent.routeAssociation,
				});
			};

			context.on("request", captureRequest);
			// Installing any route can disable the browser's HTTP cache.
			if (config.propagateTraceHeaders) {
				await context.route("**", async (route, request) => {
					const requestContext = testTraceContext.requestContexts.get(request);

					if (requestContext) {
						await propagateRouteTraceHeaders({
							route,
							request,
							traceId: testTraceContext.traceId,
							spanId: requestContext.spanId,
						});
						return;
					}

					await route.fallback();
				});
			}

			try {
				await use(context);
			} finally {
				context.off("request", captureRequest);
			}
		},
		page: async ({ page, testTraceContext, browserPageTracker }, use) => {
			browserPageTracker.registerPage(page);
			page.on("close", () => browserPageTracker.unregisterPage(page));
			page.on("console", (message) => {
				browserPageTracker.recordConsoleMessage(page, message);
			});
			page.on("pageerror", (error) => {
				browserPageTracker.recordPageError(page, error);
			});
			page.on("framenavigated", (frame) => {
				if (frame === page.mainFrame()) {
					browserPageTracker.handleFrameNavigated(page, frame.url());
				}
			});

			// Keep the response until the request ends so capture has its final timing.
			const pendingRequests = new Map<Request, Response>();
			const inFlightCaptures = new Set<Promise<void>>();

			const capture = (request: Request, response: Response) => {
				const pending = fixtureCaptureRequestResponse({
					request,
					response,
					traceContext: testTraceContext,
				})
					.catch(() => {
						// Capture can race with page teardown; never fail the test on it.
					})
					.finally(() => {
						inFlightCaptures.delete(pending);
					});
				inFlightCaptures.add(pending);
			};

			const onResponse = (response: Response) => {
				pendingRequests.set(response.request(), response);
			};

			const captureCompletedRequest = (request: Request) => {
				const response = pendingRequests.get(request);
				pendingRequests.delete(request);

				if (!response) {
					return;
				}

				capture(request, response);
			};

			page.on("response", onResponse);
			page.on("requestfinished", captureCompletedRequest);
			// Browsers can reject a script after receiving an HTTP error response.
			page.on("requestfailed", captureCompletedRequest);

			try {
				await use(page);
			} finally {
				page.off("response", onResponse);
				page.off("requestfinished", captureCompletedRequest);
				page.off("requestfailed", captureCompletedRequest);
				for (const [request, response] of pendingRequests) {
					pendingRequests.delete(request);
					capture(request, response);
				}
				if (inFlightCaptures.size > 0) {
					await waitForSettledWithTimeout(
						inFlightCaptures,
						PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS,
					);
				}
			}
		},
	});
}

/**
 * Max time the `page` fixture waits during teardown for in-flight network
 * captures to finish before letting Playwright close the page and allowing
 * `browserPageTracker` and `testTraceContext` to flush spans.
 */
export const PAGE_TEARDOWN_CAPTURE_TIMEOUT_MS = 500;

export function waitForSettledWithTimeout(
	pending: Iterable<Promise<void>>,
	timeoutMs: number,
): Promise<void> {
	let timeout: NodeJS.Timeout | undefined;
	return Promise.race([
		Promise.all(pending).then(() => {}),
		new Promise<void>((resolve) => {
			timeout = setTimeout(resolve, timeoutMs);
			timeout.unref();
		}),
	]).finally(() => {
		clearTimeout(timeout);
	});
}
