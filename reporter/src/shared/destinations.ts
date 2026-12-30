import type {
	ResolvedPlaywrightOpentelemetryConfig,
	ResolvedPlaywrightOpentelemetryDestination,
} from "./config";
import {
	type PlaywrightTraceOption,
	type PlaywrightTraceRetentionTestInfo,
	shouldRetainPlaywrightTrace,
} from "./playwright-trace";

export function filterRetainedDestinations(
	destinations: ResolvedPlaywrightOpentelemetryDestination[],
	configTrace: PlaywrightTraceOption | null,
	shouldRetainTrace: (trace: PlaywrightTraceOption | null) => boolean,
): ResolvedPlaywrightOpentelemetryDestination[] {
	return destinations.filter(
		(destination) =>
			destination.url && shouldRetainTrace(destination.trace ?? configTrace),
	);
}

export function shouldRetainAnyDestination(
	config: ResolvedPlaywrightOpentelemetryConfig,
	options: {
		trace: PlaywrightTraceOption | undefined;
		testInfo?: PlaywrightTraceRetentionTestInfo;
	},
): boolean {
	const retainsTrace = (trace: PlaywrightTraceOption | null) =>
		shouldRetainPlaywrightTrace(trace ?? options.trace, options.testInfo);
	return (
		(config.storeTraceZip && retainsTrace(config.trace)) ||
		[config.otlpDestinations, config.playwrightTraceApiDestinations].some(
			(destinations) =>
				filterRetainedDestinations(destinations, config.trace, retainsTrace)
					.length > 0,
		)
	);
}
