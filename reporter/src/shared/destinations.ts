import type {
	ResolvedPlaywrightOpentelemetryConfig,
	ResolvedPlaywrightOpentelemetryDestination,
} from "./config";
import type { PlaywrightTraceOption } from "./playwright-trace";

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

/** Whether local trace ZIP storage or any configured destination retains this test. */
export function hasRetainedOutput(
	config: Pick<
		ResolvedPlaywrightOpentelemetryConfig,
		| "storeTraceZip"
		| "trace"
		| "otlpDestinations"
		| "playwrightTraceApiDestinations"
	>,
	shouldRetainTrace: (trace: PlaywrightTraceOption | null) => boolean,
): boolean {
	return (
		(config.storeTraceZip && shouldRetainTrace(config.trace)) ||
		[config.otlpDestinations, config.playwrightTraceApiDestinations].some(
			(destinations) =>
				filterRetainedDestinations(
					destinations,
					config.trace,
					shouldRetainTrace,
				).length > 0,
		)
	);
}
