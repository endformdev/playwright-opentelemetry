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

Reporter step spans in Before Hooks carry `playwright.test.phase: "before"`; spans in After Hooks and Worker Cleanup carry `playwright.test.phase: "after"`. This custom attribute is inherited by nested hooks, fixtures, steps, and Node `fetch` spans captured during Before Hooks or After Hooks. Captured Node `fetch` spans include call-site `code.file.path`, `code.line.number`, and `code.column.number`, and are parented under their enclosing hook, fixture, or `test.step` span by timestamp (unless inside `withSpan`, which remains their parent). When timing is ambiguous—such as concurrent sibling `test.step` blocks or zero-millisecond fetches on a step boundary—the span falls back to the lowest common enclosing step or the root test span; a bare test-body `fetch` running concurrently alongside a single `test.step` may still be attributed to that overlapping step. Test-body steps, test-body `fetch` spans, and the root test span omit `playwright.test.phase`.

The trace viewer derives base test information from the root `playwright.test` span attributes, including `test.case.title`, `playwright.test.describes`, `playwright.test.status`, `code.file.path`, and `code.line.number`.

To serve this API from your own storage, see [Deploy your own Trace API](deploy-the-trace-api.md).
