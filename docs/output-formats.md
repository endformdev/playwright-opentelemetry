---
title: Output formats
description: The layout of the local opentelemetry-trace.zip and the Trace API endpoints the trace viewer reads.
sidebar:
  order: 4
---

The trace viewer reads trace data in two forms: a local trace ZIP written by the reporter, and a Trace API that serves the same data over HTTP.

## `opentelemetry-trace.zip` format

When `storeTraceZip: true` and Playwright retained a trace for the test, a local copy of trace data will be stored to your results folder with the format:

```
{file.spec}:{linenumber}-{testId}-pw-otel.zip
- traces/
  - playwright-opentelemetry.json <-- the OTLP request body of all trace data collected by the reporter related to this test. Test metadata is stored on the root `playwright.test` span.
- manifest.json <-- screenshot metadata with timestamps, ZIP paths, and optional viewport CSS dimensions
- actions.json <-- optional: version 1 list of recorded page actions (`pageId`, `start`, `end`, `method`, and viewport CSS `point`, `box`, `dragFrom`, `failed`)
- screenshots/ <-- the screenshots captured during the test run
  - {pageId}-{timestamp}.jpeg <-- pageId matches the page's `browser.page.id` span attribute
```

## Trace API

The trace viewer can also load traces from a trace-specific API base URL, for example `/playwright-otel-trace-viewer/v1/{traceId}`. That base URL must respond to the following endpoints:

- `GET {baseUrl}/traces` - merged OTLP trace export response
  - Response format `{ "resourceSpans": [...] }`
  - Returns `404` when the trace does not exist
- `GET {baseUrl}/screenshots.zip` - ZIP containing root `manifest.json`, optional `actions.json`, and `screenshots/*`, or `404` when there are no screenshots

Reporter step spans in Before Hooks carry `playwright.test.phase: "before"`; spans in After Hooks and Worker Cleanup carry `playwright.test.phase: "after"`. This custom attribute is inherited by nested hooks, fixtures, and steps. Test-body steps and the root test span omit it.

The trace viewer derives base test information from the root `playwright.test` span attributes, including `test.case.title`, `playwright.test.describes`, `playwright.test.status`, `code.file.path`, and `code.line.number`.

The root `playwright.test` span may also carry additive fixture and worker precondition attributes:

- `playwright.test.fixtures` (`string[]`) — fixture names declared in the test function's parameter destructuring (including option, `{ box: true }`, and worker-scoped fixtures), with `playwright-opentelemetry`'s own internal fixtures filtered out. Omitted when the test function could not be inspected (for example in reporter-only mode without the fixture).
- `playwright.worker.reused_fixtures` (`string[]`) — worker-scoped fixtures initialized by an earlier test in the same worker process that remain live during this test, without double-counting their setup duration. Uses Playwright's fixture step title (which reflects a fixture's custom `{ title }` option when set). Note: a test-scoped `{ option: true }` fixture consumed exclusively inside `beforeAll`/`afterAll` (and not by that test) is indistinguishable from a worker-fixture setup step in Playwright's step tree until a later test uses it. Omitted when empty.
- `playwright.worker.reused_before_all` (`string[]`) — `beforeAll` hook titles executed earlier in the same worker for an active ancestor suite and reused by this test. Automatically pruned when leaving a `describe` block or file. In reporter-only mode without the fixture, only untitled `beforeAll hook` steps are detected. Omitted when empty.
- `playwright.worker.test_index` (`int`) — 0-based count of tests run so far in the current worker process (`0` on a fresh or restarted worker, `1+` on a warm worker).

To serve this API from your own storage, see [Deploy your own Trace API](deploy-the-trace-api.md).
