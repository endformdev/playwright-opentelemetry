---
title: Configure the fixture
description: Switch your tests to the instrumented fixture to propagate trace context and capture screenshots.
sidebar:
  order: 2
---

The fixture propagates trace context to enable nested spans, and captures the screenshots shown with the trace. Import its `test` in place of Playwright's:

```ts
import { expect } from "@playwright/test";
import { test } from "playwright-opentelemetry/fixture";

test("has title", async ({ page }) => {
	await page.goto("https://playwright.dev/");

	await expect(page).toHaveTitle(/Playwright/);
});
```

## Screenshots

The fixture captures screenshots of every page in a test through Playwright's [`page.screencast`](https://playwright.dev/docs/api/class-screencast) API, sharing the browser's existing screencast rather than starting a second one. Alongside screenshots, it records where pointer and element actions (such as clicks, fills, and drags) landed so the trace viewer can highlight them; typed input values are not recorded. Both are stored with the trace and follow the [trace retention](configure-the-reporter.md#trace-retention) settings. They don't depend on Playwright's own trace screenshots, so you can set `screenshots: false` in Playwright's `trace` option.

Tests can still use `page.screencast` themselves. To turn screenshots (and action highlights) off, set `use.playwrightOpentelemetry.screenshots` to `false`.

> [!NOTE]
> On Playwright versions before 1.61, screenshots are read from Playwright's trace instead, so keep Playwright's trace screenshots on (for example `trace: "on"`). Action highlights require Playwright 1.63 or newer running an in-process browser; with older versions or remote browsers, screenshots are still captured without action highlights.

## Custom spans and fetch capture scoping

Use `withSpan` from `playwright-opentelemetry/fixture` to record custom OpenTelemetry spans from test or helper code, and `withoutFetchCapture` (or `{ captureFetch: false }`) to exclude third-party `fetch` calls from automatic HTTP span capture and `traceparent` propagation:

```ts
import {
	test,
	withSpan,
	withoutFetchCapture,
} from "playwright-opentelemetry/fixture";

test("places an order", async () => {
	await withSpan(
		"seed-order-fixture",
		async (span) => {
			span.setAttributes({
				"fixture.source": "orders-api",
				"fixture.count": 3,
			});
			span.addEvent("fixture.seeded", { "fixture.table": "orders" });
			// Third-party fetch calls inside captureFetch: false are not captured or given traceparent.
			await fetch("https://third-party.example/v1/seed", { method: "POST" });
		},
		{ kind: "client", captureFetch: false },
	);

	await withoutFetchCapture(async () => {
		await fetch("https://telemetry.example/ping");
	});
});
```

- Outside an active test trace, `withSpan` runs the callback with a no-op span handle and returns its result.
- Nested `withSpan` calls and captured `fetch` calls inside `withSpan` (when `captureFetch` is enabled) become children of the enclosing custom span. Top-level custom spans attach to the test root span (not an enclosing `test.step`, because custom spans are exported directly from the worker rather than matched against reporter step spans); `fetch` calls inside a custom span still inherit `playwright.test.phase` when made during Before Hooks or After Hooks.
- Any custom span still open when a test ends or times out is finalized with an error status before fixture spans are flushed.

### Zero-dependency library integration

Libraries running inside a Playwright worker can use the same primitives without depending on `playwright-opentelemetry` by reading `globalThis[Symbol.for("playwright-opentelemetry.runtime")]`:

```ts
const runtime = globalThis[Symbol.for("playwright-opentelemetry.runtime")];
// { version: 1, withSpan, withoutFetchCapture }
```

Additive changes to the runtime contract keep `version: 1`; breaking changes increment `version`. Registration never overwrites an existing runtime with `version >= 1`.
