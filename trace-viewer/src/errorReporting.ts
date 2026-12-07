import type { CaptureResult, PostHog } from "posthog-js";
import { TraceAccessError } from "./trace-info-loader/traceAccessError";

const DEFAULT_POSTHOG_HOST = "https://eu.i.posthog.com";
const DEFAULT_POSTHOG_UI_HOST = "https://eu.posthog.com";

const SAFE_URL_QUERY_PARAMS = new Set(["view", "theme", "action"]);

const URL_EVENT_PROPERTIES = [
	"$current_url",
	"$referrer",
	"$initial_current_url",
	"$initial_referrer",
] as const;

const BROWSER_NETWORK_ERROR_MESSAGES = new Set([
	"Failed to fetch",
	"NetworkError when attempting to fetch resource.",
	"Load failed",
]);

const SENSITIVE_TOKEN_PARAM_PATTERN =
	/([?&](?:traceToken|compareToken)=)[^&\s"'#:;,)]+/gi;

const MAX_PENDING_EXCEPTIONS = 20;

interface PendingException {
	error: unknown;
	properties: Record<string, string | number | boolean> | undefined;
}

let posthogClient: PostHog | null = null;
let loadingPromise: Promise<void> | null = null;
const pendingExceptions: PendingException[] = [];

/**
 * Starts opt-in PostHog crash reporting when built with `VITE_POSTHOG_KEY`.
 *
 * When `VITE_POSTHOG_KEY` is unset (local dev, npm builds, self-hosted defaults),
 * the dynamic import of `posthog-js` is dead-code-eliminated at build time.
 */
export function initErrorReporting(): void {
	if (!import.meta.env.VITE_POSTHOG_KEY) return;

	const key = import.meta.env.VITE_POSTHOG_KEY.trim();
	if (!key || posthogClient || loadingPromise) return;

	const apiHost =
		import.meta.env.VITE_POSTHOG_HOST?.trim() || DEFAULT_POSTHOG_HOST;
	const uiHost =
		import.meta.env.VITE_POSTHOG_UI_HOST?.trim() || DEFAULT_POSTHOG_UI_HOST;

	// A sandboxed iframe without `allow-same-origin` has an opaque origin ("null"),
	// so a relative proxy path like `/p5g` cannot resolve.
	if (
		typeof window !== "undefined" &&
		window.location.origin === "null" &&
		apiHost.startsWith("/")
	) {
		return;
	}

	loadingPromise = import("posthog-js")
		.then(({ default: posthog }) => {
			posthog.init(key, {
				api_host: apiHost,
				ui_host: uiHost,
				defaults: "2025-05-24",
				persistence: "memory",
				person_profiles: "identified_only",
				autocapture: false,
				capture_pageview: false,
				capture_pageleave: false,
				disable_session_recording: true,
				disable_surveys: true,
				capture_exceptions: true,
				before_send: sanitizeEvent,
				loaded: (instance) => {
					instance.register({ app: "trace-viewer" });
				},
			});

			posthogClient = posthog;
			for (const pending of pendingExceptions.splice(0)) {
				posthog.captureException(pending.error, pending.properties);
			}
		})
		.catch(() => {
			pendingExceptions.length = 0;
			loadingPromise = null;
		});
}

/**
 * Reports an unexpected error when PostHog error reporting is enabled.
 * Skips expected access denials, aborts, and generic browser network errors.
 */
export function captureException(
	error: unknown,
	properties?: Record<string, string | number | boolean>,
): void {
	if (!import.meta.env.VITE_POSTHOG_KEY) return;
	if (!shouldCaptureException(error)) return;

	if (posthogClient) {
		posthogClient.captureException(error, properties);
		return;
	}

	if (loadingPromise && pendingExceptions.length < MAX_PENDING_EXCEPTIONS) {
		pendingExceptions.push({ error, properties });
	}
}

/** Returns false for expected access, abort, and browser network errors. */
export function shouldCaptureException(error: unknown): boolean {
	if (error instanceof TraceAccessError) return false;
	if (isAbortError(error)) return false;
	if (
		error instanceof TypeError &&
		BROWSER_NETWORK_ERROR_MESSAGES.has(error.message)
	) {
		return false;
	}
	return true;
}

/**
 * Restricts outgoing PostHog traffic to `$exception` events, drops noisy
 * browser network/abort exceptions, and strips trace URLs and auth tokens.
 */
export function sanitizeEvent(
	event: CaptureResult | null,
): CaptureResult | null {
	if (!event || event.event !== "$exception") return null;

	const properties = { ...event.properties };

	const exceptionList = properties.$exception_list;
	if (Array.isArray(exceptionList) && exceptionList.length > 0) {
		if (exceptionList.every(isIgnoredExceptionEntry)) {
			return null;
		}
		properties.$exception_list = exceptionList.map(scrubExceptionEntry);
	}

	for (const key of URL_EVENT_PROPERTIES) {
		const value = properties[key];
		if (typeof value === "string") {
			properties[key] = sanitizeUrl(value);
		}
	}

	return {
		...event,
		properties,
	};
}

/**
 * Keeps only origin, pathname, and non-sensitive display query parameters so
 * private trace URLs, signed links, and tokens are never sent.
 */
export function sanitizeUrl(rawUrl: string): string {
	try {
		const url = new URL(rawUrl);
		const safeParams = new URLSearchParams();
		for (const [key, value] of url.searchParams) {
			if (SAFE_URL_QUERY_PARAMS.has(key)) {
				safeParams.append(key, value);
			}
		}
		url.search = safeParams.toString();
		url.hash = "";
		return url.toString();
	} catch {
		return "";
	}
}

/** Redacts `traceToken` and `compareToken` values from error text. */
export function scrubSensitiveTokens(text: string): string {
	return text.replace(SENSITIVE_TOKEN_PARAM_PATTERN, "$1[redacted]");
}

function isAbortError(error: unknown): boolean {
	return (
		(error instanceof DOMException || error instanceof Error) &&
		error.name === "AbortError"
	);
}

function isIgnoredExceptionEntry(entry: unknown): boolean {
	if (typeof entry !== "object" || entry === null) return false;
	const { type, value } = entry as { type?: unknown; value?: unknown };
	if (type === "AbortError") return true;
	if (
		type === "TypeError" &&
		typeof value === "string" &&
		BROWSER_NETWORK_ERROR_MESSAGES.has(value)
	) {
		return true;
	}
	return false;
}

function scrubExceptionEntry(entry: unknown): unknown {
	if (typeof entry !== "object" || entry === null) return entry;
	const record = entry as Record<string, unknown>;
	if (typeof record.value !== "string") return entry;
	const scrubbed = scrubSensitiveTokens(record.value);
	if (scrubbed === record.value) return entry;
	return { ...record, value: scrubbed };
}
