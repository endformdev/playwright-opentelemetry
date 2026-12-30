import type { Request, Route } from "@playwright/test";
import { generateSpanId, traceparentHeader } from "../shared/otel";
import type { TestTraceContext } from "./trace-context";

export interface StoreRequestTraceContextOptions {
	request: Request;
	traceContext: TestTraceContext;
	parentSpanId: string;
	routeAssociation: "active-route" | "active-page" | "root";
	pageId?: string;
	contextId?: string;
}

export interface PropagateRouteTraceHeadersOptions {
	route: Route;
	request: Request;
	traceId: string;
	spanId: string;
}

export function storeRequestTraceContext({
	request,
	traceContext,
	parentSpanId,
	routeAssociation,
	pageId,
	contextId,
}: StoreRequestTraceContextOptions): string {
	const spanId = generateSpanId();

	traceContext.requestContexts.set(request, {
		traceId: traceContext.traceId,
		spanId,
		parentSpanId,
		routeAssociation,
		...(pageId ? { pageId } : {}),
		...(contextId ? { contextId } : {}),
	});

	return spanId;
}

/**
 * Intercepts network requests to propagate trace context via traceparent header.
 * @param options - The propagator options
 */
export async function propagateRouteTraceHeaders({
	route,
	request,
	traceId,
	spanId,
}: PropagateRouteTraceHeadersOptions): Promise<void> {
	await route.fallback({
		headers: {
			...request.headers(),
			traceparent: traceparentHeader(traceId, spanId),
		},
	});
}
