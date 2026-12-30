import path from "node:path";
import type { SpanAttributeValue } from "./otel";

/**
 * Sanitized `storageState` metadata for the test's default context and any
 * custom `browser.newContext()` calls. The fixture sanitizes before storing,
 * so cookie values, localStorage entries, and auth tokens never enter handoff
 * files, test attachments, or OTLP spans.
 */
export const STORAGE_STATE_ATTACHMENT_NAME =
	"playwright-opentelemetry-storage-state";

/**
 * The file name the fixture gives its wrapper around `Browser.newContext`.
 * Playwright skips frames of Node's own modules when locating a step, so the
 * `Create context` step still points at the test's line, not at the wrapper.
 */
export const BROWSER_CONTEXT_WRAPPER_FILE =
	"node:playwright-opentelemetry/browser-context";

export const ATTR_CONTEXT_STORAGE_STATE =
	"playwright.context.storage_state" as const;
export const ATTR_CONTEXT_STORAGE_STATE_COOKIE_COUNT =
	"playwright.context.storage_state.cookie_count" as const;
export const ATTR_CONTEXT_STORAGE_STATE_ORIGINS =
	"playwright.context.storage_state.origins" as const;

export type SanitizedStorageState =
	| { kind: "path"; path: string }
	| { kind: "inline"; cookieCount: number; origins: string[] }
	| { kind: "empty" };

export interface BrowserContextLocation {
	file: string;
	line: number;
	column: number;
}

export interface CapturedBrowserContextStorageState {
	/**
	 * Sanitized `storageState` for this `browser.newContext()` call, or
	 * `undefined` when the call explicitly had no `storageState`.
	 */
	storageState?: SanitizedStorageState;
	/**
	 * Where the test made the call, relative to Playwright's `rootDir`.
	 */
	location?: BrowserContextLocation;
}

export interface StorageStateHandoff {
	/**
	 * Set when the fixture resolved the test's default `storageState`, so an
	 * explicit `test.use({ storageState: undefined })` overrides a project-level
	 * `use.storageState` instead of falling back to it.
	 */
	hasDefaultStorageState?: boolean;
	defaultStorageState?: SanitizedStorageState;
	contexts: CapturedBrowserContextStorageState[];
}

const WINDOWS_ABSOLUTE_PATH = /^(?:[a-zA-Z]:[/\\]|\\\\)/;

/**
 * Reads the raw `storageState` configured on a Playwright project's `use`
 * options, checking both `use.storageState` and `use.contextOptions.storageState`.
 */
export function getProjectRawStorageState(project: unknown): unknown {
	const use = (
		project as
			| {
					use?: {
						storageState?: unknown;
						contextOptions?: { storageState?: unknown };
					};
			  }
			| undefined
	)?.use;
	if (!use) {
		return undefined;
	}
	return use.storageState !== undefined
		? use.storageState
		: use.contextOptions?.storageState;
}

/**
 * Converts a Playwright `storageState` option (file path or inline object)
 * into a strictly sanitized summary. Never retains cookie names/values,
 * localStorage/sessionStorage/IndexedDB entries, WebAuthn credentials, or
 * absolute host paths outside `rootDir`.
 */
export function sanitizeStorageState(
	value: unknown,
	rootDir?: string,
): SanitizedStorageState | undefined {
	if (typeof value === "string") {
		const sanitizedPath = sanitizeStorageStatePath(value, rootDir);
		return sanitizedPath ? { kind: "path", path: sanitizedPath } : undefined;
	}

	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}

	const record = value as Record<string, unknown>;
	const hasKnownField =
		"cookies" in record || "origins" in record || "credentials" in record;
	if (!hasKnownField) {
		return undefined;
	}

	const cookieCount = Array.isArray(record.cookies) ? record.cookies.length : 0;
	const rawOrigins = Array.isArray(record.origins) ? record.origins : [];
	const credentialCount = Array.isArray(record.credentials)
		? record.credentials.length
		: 0;

	if (cookieCount === 0 && rawOrigins.length === 0 && credentialCount === 0) {
		return { kind: "empty" };
	}

	const origins = sanitizeOrigins(rawOrigins);
	return { kind: "inline", cookieCount, origins };
}

/**
 * Normalizes a `storageState` file path for OTLP export:
 * - Paths inside `rootDir` become relative to `rootDir` with forward slashes.
 * - Absolute paths outside `rootDir` (or when `rootDir` is unknown) are reduced
 *   to their basename so host filesystem details are never leaked.
 * - Relative paths are normalized with forward slashes (and made relative to
 *   `rootDir` when they resolve inside it).
 */
export function sanitizeStorageStatePath(
	rawPath: string,
	rootDir?: string,
): string | undefined {
	if (rawPath.trim() === "") {
		return undefined;
	}

	const isWinAbsolute = WINDOWS_ABSOLUTE_PATH.test(rawPath);
	const isPosixAbsolute = rawPath.startsWith("/");
	if (isWinAbsolute || isPosixAbsolute || path.isAbsolute(rawPath)) {
		const relativeToRoot = relativeIfInsideRoot(rawPath, rootDir);
		if (relativeToRoot) {
			return relativeToRoot;
		}
		return safeBasename(rawPath);
	}

	// Relative path: if resolving against cwd lands inside rootDir, express it
	// relative to rootDir so e.g. `test-e2e/.auth/owner.json` becomes
	// `.auth/owner.json`. Otherwise keep the normalized relative path.
	if (rootDir && path.isAbsolute(rootDir)) {
		const resolved = path.resolve(rawPath);
		const relativeToRoot = relativeIfInsideRoot(resolved, rootDir);
		if (relativeToRoot) {
			return relativeToRoot;
		}
	}

	const normalized = path.posix.normalize(toForwardSlashes(rawPath));
	if (normalized === "" || normalized === ".") {
		return undefined;
	}
	return normalized;
}

/** Converts a sanitized storage state into OTLP span attributes. */
export function storageStateAttributes(
	state: SanitizedStorageState | undefined,
): Record<string, SpanAttributeValue> | undefined {
	if (!state) {
		return undefined;
	}
	if (state.kind === "path") {
		return { [ATTR_CONTEXT_STORAGE_STATE]: state.path };
	}
	if (state.kind === "empty") {
		return { [ATTR_CONTEXT_STORAGE_STATE]: "empty" };
	}

	const attributes: Record<string, SpanAttributeValue> = {
		[ATTR_CONTEXT_STORAGE_STATE]: "inline",
		[ATTR_CONTEXT_STORAGE_STATE_COOKIE_COUNT]: state.cookieCount,
	};
	if (state.origins.length > 0) {
		attributes[ATTR_CONTEXT_STORAGE_STATE_ORIGINS] = [...state.origins];
	}
	return attributes;
}

/**
 * Parses and defensively validates a storageState handoff payload produced by
 * the fixture.
 */
export function parseStorageStateHandoff(body: string): StorageStateHandoff {
	const parsed = JSON.parse(body) as Partial<StorageStateHandoff> | null;
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		Array.isArray(parsed) ||
		!Array.isArray(parsed.contexts)
	) {
		throw new Error("expected {contexts: [...]}");
	}

	const contexts: CapturedBrowserContextStorageState[] = [];
	for (const entry of parsed.contexts) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			continue;
		}
		const record = entry as Record<string, unknown>;
		const location = parseLocation(record.location);
		const storageState =
			record.storageState === undefined
				? undefined
				: parseSanitizedStorageState(record.storageState);
		if (record.storageState !== undefined && !storageState) {
			continue;
		}
		contexts.push({
			...(storageState !== undefined && { storageState }),
			...(location !== undefined && { location }),
		});
	}

	const defaultStorageState =
		parsed.defaultStorageState === undefined
			? undefined
			: parseSanitizedStorageState(parsed.defaultStorageState);

	return {
		hasDefaultStorageState: parsed.hasDefaultStorageState === true,
		...(defaultStorageState !== undefined && { defaultStorageState }),
		contexts,
	};
}

function parseSanitizedStorageState(
	value: unknown,
): SanitizedStorageState | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	if (record.kind === "empty") {
		return { kind: "empty" };
	}
	if (record.kind === "path" && typeof record.path === "string") {
		const sanitizedPath = sanitizeStorageStatePath(record.path);
		return sanitizedPath ? { kind: "path", path: sanitizedPath } : undefined;
	}
	if (
		record.kind === "inline" &&
		typeof record.cookieCount === "number" &&
		Number.isInteger(record.cookieCount) &&
		record.cookieCount >= 0 &&
		Array.isArray(record.origins)
	) {
		const origins = sanitizeOriginStrings(record.origins);
		return { kind: "inline", cookieCount: record.cookieCount, origins };
	}
	return undefined;
}

function parseLocation(value: unknown): BrowserContextLocation | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	if (
		typeof record.file === "string" &&
		typeof record.line === "number" &&
		Number.isInteger(record.line) &&
		typeof record.column === "number" &&
		Number.isInteger(record.column)
	) {
		return {
			file: toForwardSlashes(record.file),
			line: record.line,
			column: record.column,
		};
	}
	return undefined;
}

function sanitizeOrigins(rawOrigins: unknown[]): string[] {
	const origins = new Set<string>();
	for (const entry of rawOrigins) {
		if (typeof entry !== "object" || entry === null) {
			continue;
		}
		const rawOrigin = (entry as { origin?: unknown }).origin;
		const sanitized = sanitizeOriginString(rawOrigin);
		if (sanitized) {
			origins.add(sanitized);
		}
	}
	return [...origins];
}

function sanitizeOriginStrings(rawOrigins: unknown[]): string[] {
	const origins = new Set<string>();
	for (const rawOrigin of rawOrigins) {
		const sanitized = sanitizeOriginString(rawOrigin);
		if (sanitized) {
			origins.add(sanitized);
		}
	}
	return [...origins];
}

function sanitizeOriginString(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	try {
		const parsed = new URL(value);
		// `parsed.origin` strips credentials, path, query, and fragment.
		// Non-network schemes like `file://` yield the literal `"null"`.
		if (!parsed.origin || parsed.origin === "null") {
			return undefined;
		}
		return parsed.origin;
	} catch {
		return undefined;
	}
}

function relativeIfInsideRoot(
	absPath: string,
	rootDir: string | undefined,
): string | undefined {
	if (!rootDir) {
		return undefined;
	}

	const rawIsWin = WINDOWS_ABSOLUTE_PATH.test(absPath);
	const rootIsWin = WINDOWS_ABSOLUTE_PATH.test(rootDir);
	if (rawIsWin !== rootIsWin) {
		return undefined;
	}

	const pathImpl = rawIsWin ? path.win32 : path.posix;
	if (!pathImpl.isAbsolute(absPath) || !pathImpl.isAbsolute(rootDir)) {
		return undefined;
	}

	const relative = toForwardSlashes(pathImpl.relative(rootDir, absPath));
	if (
		relative === "" ||
		relative === "." ||
		relative === ".." ||
		relative.startsWith("../") ||
		relative.startsWith("/") ||
		WINDOWS_ABSOLUTE_PATH.test(relative)
	) {
		return undefined;
	}
	return relative;
}

function safeBasename(rawPath: string): string | undefined {
	const trimmed = toForwardSlashes(rawPath).replace(/\/+$/, "");
	const lastSlash = trimmed.lastIndexOf("/");
	const base = lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1);
	if (!base || base === "." || base === ".." || /^[a-zA-Z]:$/.test(base)) {
		return undefined;
	}
	return base;
}

function toForwardSlashes(value: string): string {
	return value.replace(/\\/g, "/");
}
