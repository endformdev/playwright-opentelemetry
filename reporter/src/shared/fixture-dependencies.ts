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

export interface FixtureDependenciesHandoff {
	/**
	 * Fixture names declared in the test function's parameter destructuring
	 * (`async ({ page, ownerPage }) => ...`), with internal fixtures removed.
	 * `undefined` when the test function could not be parsed (e.g. bound/native).
	 */
	declaredFixtures?: string[];
	/**
	 * Worker-scoped fixture names initialized in an earlier test of this worker
	 * process and reused (not re-setup) by this test.
	 */
	reusedWorkerFixtures: string[];
	/**
	 * `beforeAll` hook titles executed in an earlier test of this worker process
	 * for an active ancestor suite of this test and reused by this test.
	 */
	reusedBeforeAllHooks: string[];
	/** 0-based count of tests executed so far in this worker process. */
	workerTestIndex: number;
	/**
	 * Whether the worker could inspect Playwright's step tree to detect
	 * worker-scoped fixtures and `beforeAll` hooks. When `false`, the reporter
	 * can gracefully fall back to deriving worker reuse from `result.steps`.
	 */
	workerStepInspectionAvailable: boolean;
}

export function parseFixtureDependenciesHandoff(
	body: string,
): FixtureDependenciesHandoff {
	const parsed = JSON.parse(body) as Partial<FixtureDependenciesHandoff> | null;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("expected a JSON object");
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
	if (!isStringArray(parsed.reusedBeforeAllHooks)) {
		throw new Error("expected reusedBeforeAllHooks to be a string[]");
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
		declaredFixtures: parsed.declaredFixtures
			? dedupeStrings(parsed.declaredFixtures)
			: undefined,
		reusedWorkerFixtures: dedupeStrings(parsed.reusedWorkerFixtures),
		reusedBeforeAllHooks: dedupeStrings(parsed.reusedBeforeAllHooks),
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
 * Returns `[]` for functions with zero parameters (`async () => {}`) or an
 * empty destructuring pattern (`async ({}) => {}`).
 * Returns `undefined` when the function cannot be parsed safely (non-function,
 * native/bound function, or non-destructured first parameter).
 */
export function extractFixtureParameterNames(
	fn: unknown,
): string[] | undefined {
	if (typeof fn !== "function") {
		return undefined;
	}

	let source: string;
	try {
		source = Function.prototype.toString.call(fn);
	} catch {
		return undefined;
	}

	if (/\{\s*\[native code\]\s*\}$/.test(source.trim())) {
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

export function commonPrefixLength(
	a: readonly string[],
	b: readonly string[],
): number {
	const limit = Math.min(a.length, b.length);
	let i = 0;
	while (i < limit && a[i] === b[i]) {
		i++;
	}
	return i;
}

export function isSuitePathPrefix(
	prefix: readonly string[],
	full: readonly string[],
): boolean {
	if (prefix.length > full.length) {
		return false;
	}
	for (let i = 0; i < prefix.length; i++) {
		if (prefix[i] !== full[i]) {
			return false;
		}
	}
	return true;
}

function isStringArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) && value.every((item) => typeof item === "string")
	);
}

/**
 * Finds the `(` that begins a function's parameter list, skipping comments and
 * leading `async` / `function` / function name tokens. Returns `-1` if `{` or
 * `=>` appears before `(` (such as an unparenthesized arrow parameter `x =>`).
 */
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

/**
 * Finds the matching closing delimiter for `openChar` at `startIndex`, skipping
 * comments, strings, template literals, and nested delimiters.
 */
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

/** Removes JS comments outside of string and template literals. */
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

/** Strips a top-level `= defaultExpr` from `{ a, b } = {}`. */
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

/**
 * Extracts the property key from a single destructuring entry:
 * - `page` -> `"page"`
 * - `page: myPage` -> `"page"`
 * - `myOption = "a:b"` -> `"myOption"`
 * - `"my-fixture": f` -> `"my-fixture"`
 * - `[computed]: f` -> `undefined` (cannot resolve statically)
 */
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

function unquoteJsString(quoted: string): string {
	const quote = quoted[0];
	const inner = quoted.slice(1, -1);
	return inner.replace(
		new RegExp(`\\\\(\\\\|${quote})`, "g"),
		(_match, escaped: string) => escaped,
	);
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
