import fs from "node:fs";
import { defineConfig, devices } from "@playwright/test";
import type { PlaywrightOpentelemetryUseOptions } from "./src/fixture";

loadEnv();

const browserPageSpansTraceIdFile =
	process.env.BROWSER_PAGE_SPANS_TRACE_ID_FILE;
const browserPageSpansTraceZipPathFile =
	process.env.BROWSER_PAGE_SPANS_TRACE_ZIP_PATH_FILE;
const errorSpansTraceIdFile = process.env.ERROR_SPANS_TRACE_ID_FILE;
const spanEventsTraceIdFile = process.env.SPAN_EVENTS_TRACE_ID_FILE;
const multiContextScreenshotsTraceIdFile =
	process.env.MULTI_CONTEXT_SCREENSHOTS_TRACE_ID_FILE;
const testWorkerFetchTraceIdFile = process.env.TEST_WORKER_FETCH_TRACE_ID_FILE;
const nativeApiRequestTraceIdFile =
	process.env.NATIVE_API_REQUEST_TRACE_ID_FILE;

// Only require OTLP headers if using OTLP endpoint
if (
	process.env.OTEL_EXPORTER_OTLP_ENDPOINT &&
	!process.env.OTEL_EXPORTER_OTLP_HEADERS
) {
	throw new Error(
		"OTEL_EXPORTER_OTLP_HEADERS is required when using OTEL_EXPORTER_OTLP_ENDPOINT",
	);
}

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig<PlaywrightOpentelemetryUseOptions>({
	testDir: "./test-e2e",
	/* Run tests in files in parallel */
	fullyParallel: true,
	/* Fail the build on CI if you accidentally left test.only in the source code. */
	forbidOnly: !!process.env.CI,
	/* Retry on CI only */
	retries: process.env.CI ? 2 : 0,
	/* Opt out of parallel tests on CI. */
	workers: process.env.CI ? 1 : undefined,
	/* Reporter to use. See https://playwright.dev/docs/test-reporters */
	reporter: [
		["./dist/reporter.mjs"],
		["./test-e2e/request-step-location-reporter.ts"],
		["./test-e2e/action-highlights-reporter.ts"],
		["./test-e2e/step-fields-reporter.ts"],
		["./test-e2e/test-metadata-reporter.ts"],
		...(browserPageSpansTraceIdFile ||
		browserPageSpansTraceZipPathFile ||
		errorSpansTraceIdFile ||
		spanEventsTraceIdFile ||
		multiContextScreenshotsTraceIdFile ||
		testWorkerFetchTraceIdFile ||
		nativeApiRequestTraceIdFile
			? ([["./test-e2e/browser-page-spans-trace-id-file-reporter.ts"]] as const)
			: []),
	],
	/* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
	use: {
		playwrightOpentelemetry: {
			debug: false,
			storeTraceZip: true,
			...(process.env.PLAYWRIGHT_TRACE_API_ENDPOINT && {
				playwrightTraceApiEndpoint: {
					url: process.env.PLAYWRIGHT_TRACE_API_ENDPOINT,
				},
			}),
		},
		/* Base URL to use in actions like `await page.goto('')`. */
		// baseURL: 'http://localhost:3000',
		/* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
		// Screenshots come from the fixture's screencast capture, not from
		// Playwright's trace, so prove they work with trace screenshots off.
		trace: {
			mode: "on",
			screenshots: false,
			snapshots: false,
			sources: false,
			attachments: false,
		},
	},

	/* Configure projects for major browsers */
	projects: [
		{
			name: "chromium",
			testIgnore: /test-metadata(?:\.setup)?\.spec\.ts$/,
			use: { ...devices["Desktop Chrome"] },
		},
		{
			name: "metadata-setup",
			testMatch: /test-metadata\.setup\.spec\.ts$/,
			use: { ...devices["Desktop Chrome"] },
		},
		{
			name: "metadata-dependent",
			testMatch: /test-metadata\.spec\.ts$/,
			dependencies: ["metadata-setup"],
			use: { ...devices["Desktop Chrome"] },
		},
	],

	/* Run your local dev server before starting the tests */
	// webServer: {
	//   command: 'npm run start',
	//   url: 'http://localhost:3000',
	//   reuseExistingServer: !process.env.CI,
	// },
});

function loadEnv() {
	const envFile = ".env";
	if (fs.existsSync(envFile)) {
		const lines = fs.readFileSync(envFile, "utf-8").split("\n");
		for (const line of lines) {
			if (!line || line.startsWith("#")) continue;
			const equalIndex = line.indexOf("=");
			if (equalIndex === -1) continue;
			const key = line.substring(0, equalIndex).trim();
			const value = line.substring(equalIndex + 1).trim();
			if (key && value && !process.env[key]) {
				process.env[key] = value;
			}
		}
	}
}
