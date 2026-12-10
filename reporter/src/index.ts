import { PlaywrightOpentelemetryReporter } from "./reporter/reporter";

export type {
	ActiveSpan,
	PlaywrightOtelRuntime,
	SpanKindName,
	SpanStatusCodeName,
	SpanStatusInput,
	WithSpanOptions,
} from "./fixture/custom-spans";
export type {
	PlaywrightOpentelemetryConfig,
	PlaywrightOpentelemetryDestination,
	PlaywrightOpentelemetryUseOptions,
} from "./shared/config";
export type { SpanAttributeValue } from "./shared/otel";
export type { PlaywrightTraceOption } from "./shared/playwright-trace";

export default PlaywrightOpentelemetryReporter;
