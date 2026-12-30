import path from "node:path";
import type { TestStep } from "@playwright/test/reporter";
import {
	BROWSER_CONTEXT_WRAPPER_FILE,
	type CapturedBrowserContextStorageState,
} from "../shared/storage-state";

// Playwright 1.51 and older: `browser.newContext` / `browser.newContext(...)`.
const LEGACY_NEW_CONTEXT_TITLE = /^browser\.newContext(?:\(|$)/;

/**
 * Recognises the Playwright API step for `browser.newContext()` (and the
 * context-creation step inside `browser.newPage()`).
 */
export function isCreateContextStep(step: TestStep): boolean {
	if (step.category !== "pw:api") {
		return false;
	}
	return (
		step.title === "Create context" || LEGACY_NEW_CONTEXT_TITLE.test(step.title)
	);
}

/**
 * Pairs each custom `Create context` step with the sanitized `storageState`
 * the fixture recorded for that `browser.newContext()` call site.
 */
export class StorageStateMatcher {
	private readonly unclaimed: CapturedBrowserContextStorageState[];
	/** Whether Playwright located a `Create context` step in the fixture's wrapper. */
	wrapperWasVisible = false;

	constructor(
		contexts: CapturedBrowserContextStorageState[],
		private readonly rootDir: string | undefined,
	) {
		this.unclaimed = [...contexts];
	}

	take(step: TestStep): CapturedBrowserContextStorageState | undefined {
		const locatedInWrapper = isBrowserContextWrapperFile(step.location?.file);
		this.wrapperWasVisible ||= locatedInWrapper;

		if (locatedInWrapper) {
			return this.unclaimed.shift();
		}

		if (!step.location) {
			return undefined;
		}

		// Playwright's `Browser._innerNewContext` awaits before sending the
		// `newContext` RPC, so V8's async stack frame for the `Create context`
		// step often points at `await` while our synchronous wrapper captures
		// the `.newContext(` column on the same line. Prefer an exact
		// file:line:column match and fall back to matching file:line in order.
		const exactIndex = this.unclaimed.findIndex(
			(entry) =>
				entry.location !== undefined &&
				this.isSameLocation(step, entry.location, { matchColumn: true }),
		);
		if (exactIndex !== -1) {
			return this.unclaimed.splice(exactIndex, 1)[0];
		}

		const sameLineIndex = this.unclaimed.findIndex(
			(entry) =>
				entry.location !== undefined &&
				this.isSameLocation(step, entry.location, { matchColumn: false }),
		);
		if (sameLineIndex === -1) {
			return undefined;
		}
		return this.unclaimed.splice(sameLineIndex, 1)[0];
	}

	private isSameLocation(
		step: TestStep,
		location: NonNullable<CapturedBrowserContextStorageState["location"]>,
		options: { matchColumn: boolean },
	): boolean {
		if (!step.location) {
			return false;
		}
		const stepFile = this.rootDir
			? path.relative(this.rootDir, step.location.file)
			: step.location.file;
		return (
			step.location.line === location.line &&
			(!options.matchColumn || step.location.column === location.column) &&
			withForwardSlashes(stepFile) === withForwardSlashes(location.file)
		);
	}
}

export function isBrowserContextWrapperFile(file: string | undefined): boolean {
	return file !== undefined && file.includes(BROWSER_CONTEXT_WRAPPER_FILE);
}

function withForwardSlashes(file: string): string {
	return file.replace(/\\/g, "/");
}
