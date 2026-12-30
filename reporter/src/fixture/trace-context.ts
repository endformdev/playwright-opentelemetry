import type { TestInfo } from "@playwright/test";
import type { PlaywrightTraceOption } from "../shared/playwright-trace";
import type { CapturedTestFetch } from "../shared/test-fetches";
import {
	generateSpanId,
	generateTraceId,
	sendSpans,
	type Span,
	type SpanEvent,
	withPlaywrightTraceApiHeaders,
} from "../shared/otel";
import type { ResolvedPlaywrightOpentelemetryConfig } from "../shared/config";
import { filterRetainedDestinations } from "../shared/destinations";
import {
	FIXTURE_SPANS_HANDOFF_FILE,
	type FixtureHandoffTestInfo,
	readSeededTraceContext,
	TRACE_CONTEXT_HANDOFF_FILE,
	writeFixtureHandoffFile,
} from "../shared/fixture-handoff";
import {
	couldRetainPlaywrightTrace,
	type PlaywrightTracePreTestInfo,
	shouldRetainPlaywrightTrace,
} from "../shared/playwright-trace";

export const TRACE_CONTEXT_ATTACHMENT_NAME =
	"playwright-opentelemetry-trace-context";
export const FIXTURE_SPANS_ATTACHMENT_NAME =
	"playwright-opentelemetry-fixture-spans";
export const BROWSER_SERVICE_NAME = "playwright-browser";

const FIXTURE_EXPORT_RETRY_DELAYS_MS = [250, 750];
const FIXTURE_EXPORT_REQUEST_TIMEOUT_MS = 3000;

export interface PlaywrightOtelTraceContextAttachment {
	traceId: string;
	rootSpanId: string;
}

export type FixtureSpan = Omit<Span, "events"> & {
	events: SpanEvent[];
};

export interface PlaywrightOtelFixtureSpansAttachment {
	spans: Array<
		Omit<FixtureSpan, "startTime" | "endTime" | "events"> & {
			startTime: string;
			endTime: string;
			events: Array<Omit<SpanEvent, "time"> & { time: string }>;
		}
	>;
}

type FlushFixtureSpansOptions = {
	trace: PlaywrightTraceOption | undefined;
	testInfo?: FixtureHandoffTestInfo &
		Pick<TestInfo, "attach" | "expectedStatus" | "status">;
};

type RegisterExpectedTraceOptions = {
	trace: PlaywrightTraceOption | undefined;
	testInfo?: PlaywrightTracePreTestInfo;
};

export interface NetworkRequestTraceContext {
	traceId: string;
	spanId: string;
	parentSpanId: string;
	routeAssociation: "active-route" | "active-page" | "root";
}

export interface TestTraceContext extends PlaywrightOtelTraceContextAttachment {
	spans: FixtureSpan[];
	requestContexts: WeakMap<object, NetworkRequestTraceContext>;
	/** Playwright's `rootDir` for making captured call sites relative. */
	rootDir?: string;
	/** Node `globalThis.fetch` calls captured during this test attempt. */
	testFetches?: CapturedTestFetch[];
	addSpan(span: FixtureSpan): void;
}

/**
 * Uses the trace context a host seeded in the attempt's handoff directory, if
 * there is a valid one, so a host that runs the reporter in another process
 * knows the attempt's trace ID up front. Otherwise creates new IDs and hands
 * them to the reporter.
 */
export async function createTestTraceContext(
	testInfo: FixtureHandoffTestInfo &
		Pick<TestInfo, "attach"> & { config?: { rootDir?: string } },
	config: Pick<ResolvedPlaywrightOpentelemetryConfig, "attachFixtureData">,
): Promise<TestTraceContext> {
	const seeded = await readSeededTraceContext(testInfo);
	if (seeded === "invalid") {
		console.warn(
			`Ignoring invalid ${TRACE_CONTEXT_HANDOFF_FILE} for test ${testInfo.testId} (retry ${testInfo.retry}): expected {"traceId": <32 hex>, "rootSpanId": <16 hex>}. Replacing it with new IDs.`,
		);
	}
	const seededIds = seeded === "invalid" ? undefined : seeded;
	const ids = seededIds ?? {
		traceId: generateTraceId(),
		rootSpanId: generateSpanId(),
	};

	const traceContext: TestTraceContext = {
		...ids,
		spans: [],
		requestContexts: new WeakMap<object, NetworkRequestTraceContext>(),
		rootDir: testInfo.config?.rootDir,
		testFetches: [],
		addSpan(span) {
			this.spans.push(span);
		},
	};

	const body = JSON.stringify(ids);
	if (config.attachFixtureData) {
		await testInfo.attach(TRACE_CONTEXT_ATTACHMENT_NAME, {
			body,
			contentType: "application/json",
		});
	} else if (!seededIds) {
		// Overwriting an invalid seeded file keeps the reporter from failing
		// on it in onTestEnd.
		await writeFixtureHandoffFile(testInfo, TRACE_CONTEXT_HANDOFF_FILE, body);
	}

	return traceContext;
}

/**
 * Writes the expected-trace marker that lets the Trace API admit spans from the
 * app under test. Requests only carry the test's traceparent with propagation
 * on, so the marker is skipped when it is off; the fixture's own spans are
 * trusted and stored without it. Never rejects, so callers can start it
 * without awaiting.
 */
export async function registerExpectedTrace(
	traceContext: TestTraceContext,
	config: ResolvedPlaywrightOpentelemetryConfig,
	options: RegisterExpectedTraceOptions,
): Promise<void> {
	if (!config.propagateTraceHeaders) {
		return;
	}

	const couldRetainTrace = (trace: PlaywrightTraceOption | null) =>
		couldRetainPlaywrightTrace(trace ?? options.trace, options.testInfo);
	const destinations = filterRetainedDestinations(
		config.playwrightTraceApiDestinations,
		config.trace,
		couldRetainTrace,
	);

	if (destinations.length === 0) {
		return;
	}

	const failures = await Promise.all(
		destinations.map(async (destination) => {
			try {
				const response = await fetch(
					`${destination.url}/playwright-otel-reporter/v1/expected-trace`,
					{
						method: "PUT",
						headers: withPlaywrightTraceApiHeaders({
							...destination.headers,
							"x-trace-id": traceContext.traceId,
						}),
					},
				);

				if (!response.ok) {
					const error = await response.text();
					return `${destination.url}: ${response.status} ${response.statusText}, ${error}`;
				}
			} catch (error) {
				return `${destination.url}: ${error instanceof Error ? error.message : String(error)}`;
			}
		}),
	);

	for (const failure of failures) {
		if (failure) {
			console.warn(
				`Failed to register expected Playwright trace ${traceContext.traceId}: ${failure}`,
			);
		}
	}
}

export async function flushFixtureSpans(
	traceContext: TestTraceContext,
	config: ResolvedPlaywrightOpentelemetryConfig,
	options: FlushFixtureSpansOptions,
): Promise<void> {
	if (traceContext.spans.length === 0) {
		return;
	}

	const shouldRetainTrace = (trace: PlaywrightTraceOption | null) =>
		shouldRetainPlaywrightTrace(trace ?? options.trace, options.testInfo);

	if (
		config.storeTraceZip &&
		options.testInfo &&
		shouldRetainTrace(config.trace)
	) {
		const body = JSON.stringify({
			spans: traceContext.spans.map(serializeSpanForAttachment),
		});
		if (config.attachFixtureData) {
			await options.testInfo.attach(FIXTURE_SPANS_ATTACHMENT_NAME, {
				body,
				contentType: "application/json",
			});
		} else {
			await writeFixtureHandoffFile(
				options.testInfo,
				FIXTURE_SPANS_HANDOFF_FILE,
				body,
			);
		}
	}

	const destinations = fixtureSpanDestinations(config, shouldRetainTrace);
	if (destinations.length === 0) {
		return;
	}

	const failures = await Promise.all(
		destinations.map(async (destination) => {
			try {
				await sendSpans(traceContext.spans, {
					tracesEndpoint: destination.tracesEndpoint,
					headers: destination.headers,
					playwrightVersion: "unknown",
					debug: config.debug,
					retryDelaysMs: FIXTURE_EXPORT_RETRY_DELAYS_MS,
					requestTimeoutMs: FIXTURE_EXPORT_REQUEST_TIMEOUT_MS,
				});
			} catch (error) {
				return `${destination.tracesEndpoint}: ${error instanceof Error ? error.message : String(error)}`;
			}
		}),
	);

	for (const failure of failures) {
		if (failure) {
			console.warn(
				`Failed to export fixture spans for trace ${traceContext.traceId}: ${failure}`,
			);
		}
	}
}

function serializeSpanForAttachment(
	span: FixtureSpan,
): PlaywrightOtelFixtureSpansAttachment["spans"][number] {
	return {
		...span,
		startTime: span.startTime.toISOString(),
		endTime: span.endTime.toISOString(),
		events: span.events.map((event) => ({
			...event,
			time: event.time.toISOString(),
		})),
	};
}

function fixtureSpanDestinations(
	config: ResolvedPlaywrightOpentelemetryConfig,
	shouldRetainTrace: (trace: PlaywrightTraceOption | null) => boolean,
): Array<{
	tracesEndpoint: string;
	headers: Record<string, string>;
}> {
	const destinations: Array<{
		tracesEndpoint: string;
		headers: Record<string, string>;
	}> = [];

	for (const destination of filterRetainedDestinations(
		config.playwrightTraceApiDestinations,
		config.trace,
		shouldRetainTrace,
	)) {
		destinations.push({
			tracesEndpoint: `${destination.url}/v1/traces`,
			headers: withPlaywrightTraceApiHeaders(destination.headers),
		});
	}

	for (const destination of filterRetainedDestinations(
		config.otlpDestinations,
		config.trace,
		shouldRetainTrace,
	)) {
		destinations.push({
			tracesEndpoint: destination.url,
			headers: destination.headers,
		});
	}

	return destinations;
}
