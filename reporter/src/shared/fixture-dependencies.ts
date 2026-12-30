export const FIXTURE_DEPENDENCIES_ATTACHMENT_NAME =
	"playwright-opentelemetry-fixture-dependencies";

/**
 * Fixtures registered by `playwright-opentelemetry` itself. Excluded from
 * reported test fixture dependencies and reused worker fixtures so traces only
 * surface user and Playwright fixtures.
 *
 * Built-in Playwright fixtures overridden by `playwright-opentelemetry`
 * (`browser`, `context`) are intentionally NOT in this set: their wrapper steps
 * are filtered by file path via {@link isInternalFixtureFile}, while user usage
 * of `browser` or `context` remains visible.
 */
export const INTERNAL_FIXTURE_NAMES = new Set<string>([
	"playwrightOpentelemetry",
	"_playwrightOpentelemetryReporterCheck",
	"_playwrightOpentelemetryApiRequests",
	"_playwrightOpentelemetryNewContexts",
	"_playwrightOpentelemetryLiveContexts",
	"testTraceInfo",
	"testTraceContext",
	"browserPageTracker",
	"browserContextCapture",
	"screencastCapture",
]);

const INTERNAL_FIXTURE_FILE_PATTERNS = [
	/(?:^|\/)dist\/playwright-opentelemetry-fixture-[^/]+\.(?:mjs|cjs|js)$/,
	/(?:^|\/)dist\/fixture\.(?:mjs|cjs|js)$/,
	/(?:^|\/)playwright-opentelemetry\/dist\/fixture\.(?:mjs|cjs|js)$/,
	/(?:^|\/)playwright-opentelemetry\/reporter\/dist\/fixture\.(?:mjs|cjs|js)$/,
	/(?:^|\/)playwright-opentelemetry\/dist\/playwright-opentelemetry-fixture-[^/]+\.(?:mjs|cjs|js)$/,
	/(?:^|\/)playwright-opentelemetry\/dist\/fixture\/index\.(?:mjs|cjs|js)$/,
	/(?:^|\/)playwright-opentelemetry\/(?:reporter\/)?src\/fixture\/playwright-opentelemetry-fixture\.ts$/,
	/(?:^|\/)playwright-opentelemetry\/(?:reporter\/)?src\/fixture\/api-request-capture\.ts$/,
] as const;

export function isInternalFixtureName(name: string): boolean {
	return INTERNAL_FIXTURE_NAMES.has(name);
}

export function isInternalFixtureFile(filePath: string): boolean {
	const file = filePath.replace(/\\/g, "/");
	return INTERNAL_FIXTURE_FILE_PATTERNS.some((pattern) => pattern.test(file));
}

export interface HookLocation {
	file: string;
	line: number;
	column: number;
}

export interface ExecutedBeforeAllHook {
	title: string;
	location?: HookLocation;
}

export interface FileBeforeAllHistoryEntry {
	testId: string;
	hooks: ExecutedBeforeAllHook[];
}

export interface FixtureDependenciesHandoff {
	/** Unique ID for the worker process lifetime (prevents cross-shard collisions in `merge-reports`). */
	workerId: string;
	/**
	 * Fixture names declared in the test function's parameter destructuring
	 * (`async ({ page, ownerPage }) => ...`), with internal fixtures removed.
	 * `undefined` when the test function could not be parsed.
	 */
	declaredFixtures?: string[];
	/**
	 * Worker-scoped fixture names (or custom step titles) initialized in an
	 * earlier test of this worker process and still live during this test.
	 */
	reusedWorkerFixtures: string[];
	/**
	 * `beforeAll` hooks that executed during this test (captured in the worker
	 * where `beforeAll` is distinguishable from `beforeEach` even with custom titles).
	 */
	executedBeforeAllHooks: ExecutedBeforeAllHook[];
	/**
	 * Ordered history of earlier tests' `beforeAll` hooks in the current file on
	 * this worker, allowing `attachFixtureData: true` + `retain-on-failure` to
	 * reconstruct suite ownership when earlier passing tests were not attached.
	 */
	priorFileBeforeAllHistory?: FileBeforeAllHistoryEntry[];
	/** 0-based count of tests executed so far in this worker process. */
	workerTestIndex: number;
	/**
	 * Whether the worker could inspect Playwright's step tree to detect
	 * worker-scoped fixtures and `beforeAll` hooks.
	 */
	workerStepInspectionAvailable: boolean;
}

export interface FixtureStepNode {
	title: string;
	category: string;
	group?: string;
	hasError?: boolean;
	location?: { file?: string; line?: number; column?: number };
	steps?: readonly FixtureStepNode[];
}

export interface FixtureStepAnalysis {
	/**
	 * Non-internal fixture names whose `(name, location)` net setup-minus-teardown
	 * balance is positive, meaning setup ran without a matching teardown (so the
	 * fixture stayed alive as a worker-scoped fixture).
	 */
	survivingFixtures: string[];
	/**
	 * Non-internal fixture names that emitted any step outside `Worker Cleanup`
	 * (including setup steps and direct `After Hooks` teardown steps). A live
	 * worker-scoped fixture never emits steps outside `Worker Cleanup`, so any
	 * name in this set can be evicted from the live worker fixture set.
	 */
	nonCleanupFixtureNames: Set<string>;
	/** Whether a top-level `Worker Cleanup` hook step ran. */
	hasWorkerCleanup: boolean;
}

/**
 * Analyzes a test's step tree (works identically on worker `_steps` and
 * reporter `TestResult.steps`).
 *
 * Playwright emits:
 * - Setup steps (`+1`) directly under `Before Hooks`, or inside nested hook
 *   steps (`beforeAll`, `beforeEach`, `afterEach`, `afterAll`). Inside a nested
 *   hook such as `beforeAll`/`afterAll`, Playwright also tears down any
 *   test-scoped fixtures before the hook returns, producing an even count for
 *   the same `(name, location)` (net `0`) and an odd count (`+1`) for fixtures
 *   that survived the hook.
 * - Teardown steps (`-1`) directly under `After Hooks` (`teardownScope("test")`)
 *   and anywhere inside `Worker Cleanup`. Notably, Playwright skips emitting a
 *   setup step for test-scoped option fixtures (`{ option: true }`, e.g.
 *   `viewport`, `userAgent`, custom options) but still emits a teardown step
 *   directly under `After Hooks`, giving them a net count of `-1` (never `> 0`).
 *
 * Any `(name, location)` with net count `> 0` was set up without being torn
 * down and is therefore a live worker-scoped fixture.
 */
export function analyzeFixtureSteps(
	steps: readonly FixtureStepNode[],
): FixtureStepAnalysis {
	const netCounts = new Map<string, { name: string; count: number }>();
	const nonCleanupFixtureNames = new Set<string>();
	let hasWorkerCleanup = false;

	const adjust = (
		name: string,
		locationKey: string,
		delta: number,
		inWorkerCleanup: boolean,
	) => {
		if (!inWorkerCleanup) {
			nonCleanupFixtureNames.add(name);
		}
		const key = `${name}\0${locationKey}`;
		const existing = netCounts.get(key);
		if (existing) {
			existing.count += delta;
		} else {
			netCounts.set(key, { name, count: delta });
		}
	};

	const walkNestedHook = (hookNode: FixtureStepNode) => {
		const hookOccurrences = new Map<
			string,
			{
				name: string;
				locationKey: string;
				count: number;
				hasSetupError: boolean;
			}
		>();
		const collect = (node: FixtureStepNode) => {
			if (node.category === "fixture") {
				const extracted = extractVisibleFixtureNode(node);
				if (extracted) {
					nonCleanupFixtureNames.add(extracted.name);
					const key = `${extracted.name}\0${extracted.locationKey}`;
					const existing = hookOccurrences.get(key);
					if (existing) {
						existing.count += 1;
					} else {
						hookOccurrences.set(key, {
							...extracted,
							count: 1,
							hasSetupError: node.hasError === true,
						});
					}
				}
			}
			for (const child of node.steps ?? []) {
				collect(child);
			}
		};
		for (const child of hookNode.steps ?? []) {
			collect(child);
		}
		for (const {
			name,
			locationKey,
			count,
			hasSetupError,
		} of hookOccurrences.values()) {
			if (count % 2 === 1 && !hasSetupError) {
				adjust(name, locationKey, 1, false);
			}
		}
	};

	const walkSubtree = (
		node: FixtureStepNode,
		delta: 1 | -1,
		inWorkerCleanup: boolean,
	) => {
		if (node.category === "fixture") {
			const extracted = extractVisibleFixtureNode(node);
			if (extracted) {
				if (delta < 0 || !node.hasError) {
					adjust(extracted.name, extracted.locationKey, delta, inWorkerCleanup);
				} else if (!inWorkerCleanup) {
					nonCleanupFixtureNames.add(extracted.name);
				}
			}
		}
		for (const child of node.steps ?? []) {
			walkSubtree(child, delta, inWorkerCleanup);
		}
	};

	for (const topLevel of steps) {
		if (topLevel.category === "hook" && topLevel.title === "Worker Cleanup") {
			hasWorkerCleanup = true;
			walkSubtree(topLevel, -1, true);
			continue;
		}
		if (topLevel.category === "hook" && topLevel.title === "After Hooks") {
			for (const child of topLevel.steps ?? []) {
				if (child.category === "hook") {
					// `afterEach` / `afterAll` hooks nested under `After Hooks`
					// can initialize worker-scoped fixtures for the first time.
					walkNestedHook(child);
				} else {
					// Direct children of `After Hooks` are `teardownScope("test")` teardowns.
					walkSubtree(child, -1, false);
				}
			}
			continue;
		}
		if (topLevel.category === "hook" && topLevel.title === "Before Hooks") {
			for (const child of topLevel.steps ?? []) {
				if (child.category === "hook") {
					// `beforeAll` / `beforeEach` hooks nested under `Before Hooks`.
					walkNestedHook(child);
				} else {
					walkSubtree(child, 1, false);
				}
			}
			continue;
		}
		walkSubtree(topLevel, 1, false);
	}

	const survivingFixtures: string[] = [];
	for (const { name, count } of netCounts.values()) {
		if (count > 0 && !survivingFixtures.includes(name)) {
			survivingFixtures.push(name);
		}
	}

	return {
		survivingFixtures,
		nonCleanupFixtureNames,
		hasWorkerCleanup,
	};
}

function extractVisibleFixtureNode(
	node: FixtureStepNode,
): { name: string; locationKey: string } | undefined {
	// Skip Playwright's internal boxed fixtures (`playwright`, `_browserOptions`,
	// `_reuseContext`), while keeping user `{ box: true }` fixtures
	// (`group === "configuration"`) and regular fixtures (`group === undefined`).
	if (node.group === "internal") {
		return undefined;
	}
	const file = node.location?.file;
	if (file && isInternalFixtureFile(file)) {
		return undefined;
	}
	const name = extractFixtureNameFromStepTitle(node.title);
	if (!name || isInternalFixtureName(name)) {
		return undefined;
	}
	const locationKey = file
		? `${normalizeFilePath(file)}:${node.location?.line ?? 0}:${node.location?.column ?? 0}`
		: "";
	return { name, locationKey };
}

export function normalizeFilePath(filePath: string): string {
	return filePath.replace(/\\/g, "/");
}

export function hookIdentityKey(hook: ExecutedBeforeAllHook): string {
	if (!hook.location) {
		return hook.title;
	}
	return `${hook.title}\0${normalizeFilePath(hook.location.file)}:${hook.location.line}:${hook.location.column}`;
}

export function parseFixtureDependenciesHandoff(
	body: string,
): FixtureDependenciesHandoff {
	const parsed = JSON.parse(body) as Partial<FixtureDependenciesHandoff> | null;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("expected a JSON object");
	}
	if (typeof parsed.workerId !== "string" || parsed.workerId.length === 0) {
		throw new Error("expected workerId to be a non-empty string");
	}
	if (
		parsed.declaredFixtures !== undefined &&
		!isStringArray(parsed.declaredFixtures)
	) {
		throw new Error("expected declaredFixtures to be a string[]");
	}
	if (!isStringArray(parsed.reusedWorkerFixtures)) {
		throw new Error("expected reusedWorkerFixtures to be a string[]");
	}
	if (!isExecutedBeforeAllHookArray(parsed.executedBeforeAllHooks)) {
		throw new Error(
			"expected executedBeforeAllHooks to be an array of { title, location? }",
		);
	}
	if (
		parsed.priorFileBeforeAllHistory !== undefined &&
		!isFileBeforeAllHistoryArray(parsed.priorFileBeforeAllHistory)
	) {
		throw new Error(
			"expected priorFileBeforeAllHistory to be an array of { testId, hooks }",
		);
	}
	if (
		typeof parsed.workerTestIndex !== "number" ||
		!Number.isInteger(parsed.workerTestIndex) ||
		parsed.workerTestIndex < 0
	) {
		throw new Error("expected workerTestIndex to be a non-negative integer");
	}
	if (typeof parsed.workerStepInspectionAvailable !== "boolean") {
		throw new Error("expected workerStepInspectionAvailable to be a boolean");
	}
	return {
		workerId: parsed.workerId,
		declaredFixtures: parsed.declaredFixtures
			? dedupeStrings(parsed.declaredFixtures)
			: undefined,
		reusedWorkerFixtures: dedupeStrings(parsed.reusedWorkerFixtures),
		executedBeforeAllHooks: parsed.executedBeforeAllHooks,
		priorFileBeforeAllHistory: parsed.priorFileBeforeAllHistory,
		workerTestIndex: parsed.workerTestIndex,
		workerStepInspectionAvailable: parsed.workerStepInspectionAvailable,
	};
}

/**
 * Extracts the fixture names declared in the first parameter's object
 * destructuring of a Playwright test function, e.g.
 * `async ({ page, ownerPage: op, myOption = "x" }) => ...` ->
 * `["page", "ownerPage", "myOption"]`.
 *
 * Matches Playwright's own `fixtureParameterNames` behavior:
 * - Calls `fn.toString()` so custom `toString` overrides are honored.
 * - Returns `[]` for zero-parameter functions (`async () => {}`), empty
 *   destructuring (`async ({}) => {}`), and bound/native functions whose
 *   signature has empty parens (`function () { [native code] }`).
 * - Returns `undefined` when the value is not a function or has a
 *   non-destructured first parameter.
 */
export function extractFixtureParameterNames(
	fn: unknown,
): string[] | undefined {
	if (typeof fn !== "function") {
		return undefined;
	}

	let source: string;
	try {
		source = fn.toString();
	} catch {
		return undefined;
	}
	if (typeof source !== "string") {
		return undefined;
	}

	const openParen = findParameterListStart(source);
	if (openParen === -1) {
		return undefined;
	}
	const closeParen = findMatchingDelimiter(source, openParen, "(", ")");
	if (closeParen === -1) {
		return undefined;
	}

	const paramsText = stripComments(
		source.slice(openParen + 1, closeParen),
	).trim();
	if (paramsText === "") {
		return [];
	}

	const params = splitTopLevelByComma(paramsText);
	const firstParamRaw = params[0]?.trim();
	if (!firstParamRaw) {
		return [];
	}

	const firstParam = stripOuterDefaultValue(firstParamRaw).trim();
	if (!firstParam.startsWith("{") || !firstParam.endsWith("}")) {
		return undefined;
	}

	const inner = firstParam.slice(1, -1).trim();
	if (inner === "") {
		return [];
	}

	const names: string[] = [];
	for (const entry of splitTopLevelByComma(inner)) {
		const trimmed = entry.trim();
		if (!trimmed || trimmed.startsWith("...")) {
			continue;
		}
		const name = extractPropertyKey(trimmed);
		if (name) {
			names.push(name);
		}
	}
	return dedupeStrings(names);
}

/**
 * Extracts the fixture name from a Playwright fixture step title:
 * - Playwright >= 1.49: `Fixture "seededOrg"` or `Fixture 'foo "bar"'`
 * - Older Playwright: `fixture: seededOrg`
 */
export function extractFixtureNameFromStepTitle(
	title: string,
): string | undefined {
	const trimmed = title.trim();
	if (trimmed.startsWith("Fixture ")) {
		const rest = trimmed.slice("Fixture ".length).trim();
		if (
			rest.length >= 2 &&
			((rest.startsWith('"') && rest.endsWith('"')) ||
				(rest.startsWith("'") && rest.endsWith("'")))
		) {
			const unquoted = unquoteJsString(rest);
			return unquoted || undefined;
		}
		return rest || undefined;
	}
	if (trimmed.startsWith("fixture:")) {
		const rest = trimmed.slice("fixture:".length).trim();
		return rest || undefined;
	}
	return undefined;
}

/**
 * Whether a Playwright `hook` step title is a test modifier (`skip modifier`,
 * `slow modifier`, `fixme modifier`, `fail modifier`) rather than a `beforeAll`
 * or `beforeEach` hook.
 */
export function isModifierHookTitle(title: string): boolean {
	return /^(?:skip|slow|fixme|fail) modifier$/.test(title);
}

export function dedupeStrings(values: readonly string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const value of values) {
		if (!seen.has(value)) {
			seen.add(value);
			result.push(value);
		}
	}
	return result;
}

function isStringArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) && value.every((item) => typeof item === "string")
	);
}

function isHookLocation(value: unknown): value is HookLocation {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { file?: unknown }).file === "string" &&
		typeof (value as { line?: unknown }).line === "number" &&
		typeof (value as { column?: unknown }).column === "number"
	);
}

function isExecutedBeforeAllHook(
	value: unknown,
): value is ExecutedBeforeAllHook {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { title?: unknown }).title === "string" &&
		((value as { location?: unknown }).location === undefined ||
			isHookLocation((value as { location?: unknown }).location))
	);
}

function isExecutedBeforeAllHookArray(
	value: unknown,
): value is ExecutedBeforeAllHook[] {
	return Array.isArray(value) && value.every(isExecutedBeforeAllHook);
}

function isFileBeforeAllHistoryArray(
	value: unknown,
): value is FileBeforeAllHistoryEntry[] {
	return (
		Array.isArray(value) &&
		value.every(
			(entry) =>
				typeof entry === "object" &&
				entry !== null &&
				typeof (entry as { testId?: unknown }).testId === "string" &&
				isExecutedBeforeAllHookArray((entry as { hooks?: unknown }).hooks),
		)
	);
}

function findParameterListStart(source: string): number {
	let i = 0;
	while (i < source.length) {
		const next = skipWhitespaceAndComments(source, i);
		if (next !== i) {
			i = next;
			continue;
		}
		const ch = source[i];
		if (ch === "(") {
			return i;
		}
		if (ch === "{" || (ch === "=" && source[i + 1] === ">")) {
			return -1;
		}
		i++;
	}
	return -1;
}

function findMatchingDelimiter(
	source: string,
	startIndex: number,
	openChar: string,
	closeChar: string,
): number {
	let depth = 0;
	let i = startIndex;
	while (i < source.length) {
		const skipped = skipCommentOrString(source, i);
		if (skipped !== i) {
			i = skipped;
			continue;
		}
		const ch = source[i];
		if (ch === openChar) {
			depth++;
		} else if (ch === closeChar) {
			depth--;
			if (depth === 0) {
				return i;
			}
		}
		i++;
	}
	return -1;
}

function stripComments(source: string): string {
	let result = "";
	let i = 0;
	while (i < source.length) {
		const ch = source[i];
		if (ch === "/" && source[i + 1] === "/") {
			const nl = source.indexOf("\n", i + 2);
			i = nl === -1 ? source.length : nl + 1;
			result += " ";
			continue;
		}
		if (ch === "/" && source[i + 1] === "*") {
			const end = source.indexOf("*/", i + 2);
			i = end === -1 ? source.length : end + 2;
			result += " ";
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			const end = skipStringOrTemplate(source, i);
			result += source.slice(i, end);
			i = end;
			continue;
		}
		result += ch;
		i++;
	}
	return result;
}

function splitTopLevelByComma(source: string): string[] {
	const parts: string[] = [];
	let start = 0;
	let braceDepth = 0;
	let bracketDepth = 0;
	let parenDepth = 0;
	let i = 0;

	while (i < source.length) {
		const skipped = skipCommentOrString(source, i);
		if (skipped !== i) {
			i = skipped;
			continue;
		}
		const ch = source[i];
		if (ch === "{") braceDepth++;
		else if (ch === "}") braceDepth--;
		else if (ch === "[") bracketDepth++;
		else if (ch === "]") bracketDepth--;
		else if (ch === "(") parenDepth++;
		else if (ch === ")") parenDepth--;
		else if (
			ch === "," &&
			braceDepth === 0 &&
			bracketDepth === 0 &&
			parenDepth === 0
		) {
			parts.push(source.slice(start, i));
			start = i + 1;
		}
		i++;
	}
	parts.push(source.slice(start));
	return parts;
}

function stripOuterDefaultValue(param: string): string {
	if (!param.startsWith("{")) {
		return param;
	}
	const closeBrace = findMatchingDelimiter(param, 0, "{", "}");
	if (closeBrace === -1) {
		return param;
	}
	const trailing = param.slice(closeBrace + 1).trim();
	if (trailing === "" || trailing.startsWith("=")) {
		return param.slice(0, closeBrace + 1);
	}
	return param;
}

function extractPropertyKey(entry: string): string | undefined {
	if (entry.startsWith("[")) {
		return undefined;
	}
	if (entry.startsWith('"') || entry.startsWith("'")) {
		const end = skipQuotedString(entry, 0);
		return unquoteJsString(entry.slice(0, end)) || undefined;
	}

	let i = 0;
	while (i < entry.length) {
		const ch = entry[i];
		if (ch === ":" || ch === "=") {
			break;
		}
		i++;
	}
	const key = entry.slice(0, i).trim();
	return key || undefined;
}

/** Decodes a single- or double-quoted JS string literal, including common escape sequences. */
function unquoteJsString(quoted: string): string {
	const inner = quoted.slice(1, -1);
	let result = "";
	for (let i = 0; i < inner.length; i++) {
		if (inner[i] !== "\\" || i + 1 >= inner.length) {
			result += inner[i];
			continue;
		}
		const next = inner[++i];
		switch (next) {
			case "n":
				result += "\n";
				break;
			case "r":
				result += "\r";
				break;
			case "t":
				result += "\t";
				break;
			case "b":
				result += "\b";
				break;
			case "f":
				result += "\f";
				break;
			case "v":
				result += "\v";
				break;
			case "0":
				result += "\0";
				break;
			case "x": {
				const hex = inner.slice(i + 1, i + 3);
				if (/^[0-9a-fA-F]{2}$/.test(hex)) {
					result += String.fromCharCode(Number.parseInt(hex, 16));
					i += 2;
				} else {
					result += next;
				}
				break;
			}
			case "u": {
				if (inner[i + 1] === "{") {
					const close = inner.indexOf("}", i + 2);
					const hex = close === -1 ? "" : inner.slice(i + 2, close);
					if (/^[0-9a-fA-F]+$/.test(hex)) {
						const codePoint = Number.parseInt(hex, 16);
						if (codePoint <= 0x10ffff) {
							result += String.fromCodePoint(codePoint);
							i = close;
							break;
						}
					}
				} else {
					const hex = inner.slice(i + 1, i + 5);
					if (/^[0-9a-fA-F]{4}$/.test(hex)) {
						result += String.fromCharCode(Number.parseInt(hex, 16));
						i += 4;
						break;
					}
				}
				result += next;
				break;
			}
			default:
				result += next;
		}
	}
	return result;
}

function skipWhitespaceAndComments(source: string, index: number): number {
	let i = index;
	while (i < source.length) {
		const ch = source[i];
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === "/" && source[i + 1] === "/") {
			const nl = source.indexOf("\n", i + 2);
			i = nl === -1 ? source.length : nl + 1;
			continue;
		}
		if (ch === "/" && source[i + 1] === "*") {
			const end = source.indexOf("*/", i + 2);
			i = end === -1 ? source.length : end + 2;
			continue;
		}
		break;
	}
	return i;
}

function skipCommentOrString(source: string, index: number): number {
	const ch = source[index];
	if (ch === "/" && source[index + 1] === "/") {
		const nl = source.indexOf("\n", index + 2);
		return nl === -1 ? source.length : nl + 1;
	}
	if (ch === "/" && source[index + 1] === "*") {
		const end = source.indexOf("*/", index + 2);
		return end === -1 ? source.length : end + 2;
	}
	if (ch === "'" || ch === '"' || ch === "`") {
		return skipStringOrTemplate(source, index);
	}
	return index;
}

function skipQuotedString(source: string, startIndex: number): number {
	const quote = source[startIndex];
	let i = startIndex + 1;
	while (i < source.length) {
		if (source[i] === "\\") {
			i += 2;
			continue;
		}
		if (source[i] === quote) {
			return i + 1;
		}
		i++;
	}
	return source.length;
}

function skipStringOrTemplate(source: string, startIndex: number): number {
	const quote = source[startIndex];
	if (quote !== "`") {
		return skipQuotedString(source, startIndex);
	}
	let i = startIndex + 1;
	while (i < source.length) {
		if (source[i] === "\\") {
			i += 2;
			continue;
		}
		if (source[i] === "$" && source[i + 1] === "{") {
			const closeBrace = findMatchingDelimiter(source, i + 1, "{", "}");
			i = closeBrace === -1 ? source.length : closeBrace + 1;
			continue;
		}
		if (source[i] === "`") {
			return i + 1;
		}
		i++;
	}
	return source.length;
}
