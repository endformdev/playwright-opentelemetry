export const ATTR_BROWSER_CONTEXT_ID = "browser.context.id" as const;
export const ATTR_BROWSER_PAGE_ID = "browser.page.id" as const;

/**
 * Browser context and page attribution for Playwright steps (`pw:api`,
 * `expect`, and default `context` fixture steps). The fixture records which
 * context and page each Playwright call acted on and hands the list to the
 * reporter, which stamps `browser.context.id` and `browser.page.id` onto the
 * matching `playwright.test.step` spans.
 */
export const STEP_ATTRIBUTION_ATTACHMENT_NAME =
	"playwright-opentelemetry-step-attribution";

/**
 * The file name the fixture gives its wrapper around `Browser.newContext`.
 * Playwright skips frames of Node's own modules when taking a step's location,
 * so the `Create context` step still points at the test's line.
 */
export const BROWSER_CONTEXT_WRAPPER_FILE =
	"node:playwright-opentelemetry/browser-context";

export interface StepAttributionLocation {
	file: string;
	line: number;
	column: number;
}

export interface RecordedStepAttribution {
	kind: "call" | "new-context";
	/** Playwright server object type (`Page`, `Frame`, `BrowserContext`, ...). */
	type?: string;
	/** Playwright server method (`click`, `goto`, `expect`, `newPage`, ...). */
	method?: string;
	contextId?: string;
	pageId?: string;
	/** Wall-clock start timestamp (ms since epoch), used to disambiguate concurrent calls at the same location. */
	startTime?: number;
	/** Call site relative to Playwright's `rootDir`, if called from user code. */
	location?: StepAttributionLocation;
}

export interface StepAttributionHandoff {
	/** `browser.context.id` of Playwright's default `context` fixture, if used. */
	defaultContextId?: string;
	/** Recorded browser calls and `browser.newContext` calls in start order. */
	calls: RecordedStepAttribution[];
}

export function isBrowserContextWrapperFile(file: string | undefined): boolean {
	return file !== undefined && file.includes(BROWSER_CONTEXT_WRAPPER_FILE);
}

export function parseStepAttributionHandoff(
	body: string,
): StepAttributionHandoff {
	const parsed = JSON.parse(body) as Partial<StepAttributionHandoff> | null;
	if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.calls)) {
		throw new Error("expected {calls: [...]}");
	}
	const calls: RecordedStepAttribution[] = [];
	for (const item of parsed.calls) {
		if (!isValidRecordedStepAttribution(item)) {
			continue;
		}
		const entry: RecordedStepAttribution = {
			kind: item.kind,
		};
		if (typeof item.type === "string") {
			entry.type = item.type;
		}
		if (typeof item.method === "string") {
			entry.method = item.method;
		}
		if (typeof item.contextId === "string" && item.contextId.length > 0) {
			entry.contextId = item.contextId;
		}
		if (typeof item.pageId === "string" && item.pageId.length > 0) {
			entry.pageId = item.pageId;
		}
		if (typeof item.startTime === "number" && Number.isFinite(item.startTime)) {
			entry.startTime = item.startTime;
		}
		if (isValidLocation(item.location)) {
			entry.location = {
				file: item.location.file,
				line: item.location.line,
				column: item.location.column,
			};
		}
		if (entry.contextId !== undefined || entry.pageId !== undefined) {
			calls.push(entry);
		}
	}
	return {
		...(typeof parsed.defaultContextId === "string" &&
		parsed.defaultContextId.length > 0
			? { defaultContextId: parsed.defaultContextId }
			: {}),
		calls,
	};
}

function isValidRecordedStepAttribution(
	value: unknown,
): value is RecordedStepAttribution {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const candidate = value as Record<string, unknown>;
	return candidate.kind === "call" || candidate.kind === "new-context";
}

function isValidLocation(value: unknown): value is StepAttributionLocation {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const candidate = value as Record<string, unknown>;
	return (
		typeof candidate.file === "string" &&
		typeof candidate.line === "number" &&
		Number.isFinite(candidate.line) &&
		typeof candidate.column === "number" &&
		Number.isFinite(candidate.column)
	);
}
