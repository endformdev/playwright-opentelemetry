import type {
	OtlpAttribute,
	OtlpExport,
	OtlpSpan,
	OtlpSpanEvent,
} from "./otlp";
import { splitLegacyStepTitle } from "./stepTitle";

/**
 * A span with timing relative to test start.
 * This is our internal representation used for rendering.
 */
export interface Span {
	id: string;
	parentId: string | null;
	traceId: string;
	/** Original span name from OTLP (e.g., "playwright.test.step", "HTTP GET") */
	name: string;
	/** Display title (e.g., test.step.title attribute, or span name as fallback) */
	title: string;
	/** What a step acted on, e.g. the locator of a `Click` (see stepTitle.ts) */
	subtitle?: string;
	/** Start time in milliseconds, relative to test start */
	startOffsetMs: number;
	/** Duration in milliseconds */
	durationMs: number;
	kind: SpanKind;
	attributes: Record<string, AttributeValue>;
	events?: SpanEvent[];
	status?: SpanStatus;
	/** Service name from resource attributes (e.g., "playwright-browser") */
	serviceName: string;
}

export type AttributeValue = string | number | boolean | string[];

export interface SpanEvent {
	name: string;
	timeOffsetMs: number;
	attributes: Record<string, AttributeValue>;
}

export interface SpanStatus {
	code: number;
	message?: string;
}

export function isErrorSpan(span: Span): boolean {
	return span.status?.code === 2;
}

export type SpanKind =
	| "internal"
	| "server"
	| "client"
	| "producer"
	| "consumer";

export function otlpExportToSpans(
	otlpExport: OtlpExport,
	testStartTimeMs: number,
): Span[] {
	const spans: Span[] = [];

	for (const resourceSpans of otlpExport.resourceSpans) {
		// Extract service.name from resource attributes
		const serviceName = extractServiceName(resourceSpans.resource.attributes);

		for (const scopeSpans of resourceSpans.scopeSpans) {
			for (const span of scopeSpans.spans) {
				spans.push(otlpSpanToSpan(span, testStartTimeMs, serviceName));
			}
		}
	}

	// Sort by start time for consistent ordering
	spans.sort((a, b) => a.startOffsetMs - b.startOffsetMs);

	return spans;
}

/**
 * Extracts the service name from resource attributes.
 */
function extractServiceName(attributes: OtlpAttribute[]): string {
	for (const attr of attributes) {
		if (attr.key === "service.name" && attr.value.stringValue) {
			return attr.value.stringValue;
		}
	}
	return "unknown";
}

/**
 * Converts a single OTLP span to our internal Span format.
 */
export function otlpSpanToSpan(
	span: OtlpSpan,
	testStartTimeMs: number,
	serviceName: string,
): Span {
	const attributes = flattenAttributes(span.attributes);
	const startTimeMs = nanoToMs(span.startTimeUnixNano);
	const endTimeMs = nanoToMs(span.endTimeUnixNano);

	const { title, subtitle } = extractTitles(attributes, span.name);

	return {
		id: span.spanId,
		parentId: span.parentSpanId ?? null,
		traceId: span.traceId,
		name: span.name,
		title,
		subtitle,
		startOffsetMs: startTimeMs - testStartTimeMs,
		durationMs: endTimeMs - startTimeMs,
		kind: spanKindFromOtlp(span.kind),
		attributes,
		events: span.events.map((event) =>
			otlpEventToSpanEvent(event, startTimeMs),
		),
		status: span.status,
		serviceName,
	};
}

function otlpEventToSpanEvent(
	event: OtlpSpanEvent,
	spanStartTimeMs: number,
): SpanEvent {
	return {
		name: event.name,
		timeOffsetMs: nanoToMs(event.timeUnixNano) - spanStartTimeMs,
		attributes: flattenAttributes(event.attributes),
	};
}

/**
 * OTLP span.kind values as defined in the OpenTelemetry specification.
 * @see https://opentelemetry.io/docs/specs/otel/trace/api/#spankind
 */
const OTLP_SPAN_KIND = {
	UNSPECIFIED: 0,
	INTERNAL: 1,
	SERVER: 2,
	CLIENT: 3,
	PRODUCER: 4,
	CONSUMER: 5,
} as const;

/**
 * Maps OTLP span.kind integer to SpanKind string.
 */
function spanKindFromOtlp(otlpKind: number): SpanKind {
	switch (otlpKind) {
		case OTLP_SPAN_KIND.SERVER:
			return "server";
		case OTLP_SPAN_KIND.CLIENT:
			return "client";
		case OTLP_SPAN_KIND.PRODUCER:
			return "producer";
		case OTLP_SPAN_KIND.CONSUMER:
			return "consumer";
		default:
			return "internal";
	}
}

const TITLE_ATTRIBUTES = [
	"test.step.title", // Playwright step title
	"test.case.title", // Playwright test title
] as const;

function flattenAttributes(
	attrs: OtlpAttribute[],
): Record<string, AttributeValue> {
	const result: Record<string, AttributeValue> = {};
	for (const attr of attrs) {
		const value = extractAttributeValue(attr);
		if (value !== undefined) {
			result[attr.key] = value;
		}
	}
	return result;
}

function extractAttributeValue(
	attr: OtlpAttribute,
): AttributeValue | undefined {
	const { value } = attr;
	if (value.stringValue !== undefined) return value.stringValue;
	if (value.intValue !== undefined) return value.intValue;
	if (value.doubleValue !== undefined) return value.doubleValue;
	if (value.boolValue !== undefined) return value.boolValue;
	if (value.arrayValue !== undefined) {
		return value.arrayValue.values.flatMap((item) =>
			item.stringValue === undefined ? [] : [item.stringValue],
		);
	}
	return undefined;
}

function extractTitle(
	attrs: Record<string, AttributeValue>,
	spanName: string,
): string {
	const browserResourceType = attrs["browser.resource.type"];
	const urlPath = attrs["url.path"];
	if (
		(browserResourceType === "page" || browserResourceType === "route") &&
		typeof urlPath === "string" &&
		urlPath.length > 0
	) {
		return urlPath;
	}

	for (const key of TITLE_ATTRIBUTES) {
		const value = attrs[key];
		if (typeof value === "string" && value.length > 0) {
			return value;
		}
	}
	return spanName;
}

/** Before Playwright 1.63 these steps have the locator glued onto the title */
const LEGACY_LOCATOR_STEP_CATEGORIES = new Set(["pw:api", "expect"]);

function extractTitles(
	attrs: Record<string, AttributeValue>,
	spanName: string,
): { title: string; subtitle?: string } {
	const title = extractTitle(attrs, spanName);
	const subtitle = attrs["test.step.subtitle"];
	if (typeof subtitle === "string" && subtitle.length > 0) {
		return { title, subtitle };
	}
	const category = attrs["test.step.category"];
	if (
		typeof category === "string" &&
		LEGACY_LOCATOR_STEP_CATEGORIES.has(category) &&
		title === attrs["test.step.title"]
	) {
		return splitLegacyStepTitle(title) ?? { title };
	}
	const agentDecision = formatSingleLineSubtitle(attrs["agent.decision"]);
	if (agentDecision) {
		return { title, subtitle: agentDecision };
	}
	const aiModel =
		formatSingleLineSubtitle(attrs["ai.model"]) ??
		formatSingleLineSubtitle(attrs["gen_ai.response.model"]) ??
		formatSingleLineSubtitle(attrs["gen_ai.request.model"]);
	if (aiModel) {
		return { title, subtitle: aiModel };
	}
	return { title };
}

function nanoToMs(nanoStr: string): number {
	// Use BigInt for precision, then convert to number for ms
	const nanos = BigInt(nanoStr);
	return Number(nanos / BigInt(1_000_000));
}

const MAX_SUBTITLE_LENGTH = 80;

function formatSingleLineSubtitle(
	value: AttributeValue | undefined,
): string | undefined {
	if (typeof value !== "string") return undefined;
	const firstLine = value
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!firstLine) return undefined;
	if (firstLine.length <= MAX_SUBTITLE_LENGTH) return firstLine;
	return `${firstLine.slice(0, MAX_SUBTITLE_LENGTH - 1)}…`;
}
