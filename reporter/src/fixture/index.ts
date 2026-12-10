import { test as base } from "@playwright/test";
import { createPlaywrightOtelTest } from "./playwright-opentelemetry-fixture";

export * from "@playwright/test";
export {
	type ActiveSpan,
	PLAYWRIGHT_OTEL_RUNTIME_SYMBOL,
	type PlaywrightOtelRuntime,
	type SpanKindName,
	type SpanStatusCodeName,
	type SpanStatusInput,
	type WithSpanOptions,
	withoutFetchCapture,
	withSpan,
} from "./custom-spans";
export type {
	PlaywrightOpentelemetryConfig,
	PlaywrightOpentelemetryDestination,
	PlaywrightOpentelemetryUseOptions,
} from "../shared/config";
export type { SpanAttributeValue } from "../shared/otel";
export type { PlaywrightTraceOption } from "../shared/playwright-trace";
export const test = createPlaywrightOtelTest(base);
