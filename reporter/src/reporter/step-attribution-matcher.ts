import path from "node:path";
import type { TestStep } from "@playwright/test/reporter";
import {
	isBrowserContextWrapperFile,
	type RecordedStepAttribution,
	type StepAttributionHandoff,
	type StepAttributionLocation,
} from "../shared/step-attribution";
import { apiRequestStepCall } from "./api-request-matcher";

export interface StepAttributionMatch {
	contextId?: string;
	pageId?: string;
	/** User call site recorded by the wrapper, used if Playwright exposed the wrapper frame. */
	location?: StepAttributionLocation;
}

/**
 * Pairs Playwright `TestStep`s (`Fixture "context"`, `Create context`,
 * `pw:api`, and `expect` steps) with the browser context/page attributions the
 * fixture recorded for them.
 */
export class StepAttributionMatcher {
	private readonly defaultContextId: string | undefined;
	private readonly unclaimed: RecordedStepAttribution[];
	/** Whether Playwright located a `Create context` step in the fixture's wrapper. */
	wrapperWasVisible = false;

	constructor(
		handoff: StepAttributionHandoff,
		private readonly rootDir: string | undefined,
	) {
		this.defaultContextId = handoff.defaultContextId;
		this.unclaimed = [...handoff.calls];
	}

	take(
		step: TestStep,
		options: {
			locationOverride?: StepAttributionLocation;
			insideDefaultContextFixture?: boolean;
		} = {},
	): StepAttributionMatch | undefined {
		if (step.category === "fixture") {
			if (isDefaultContextFixtureStep(step) && this.defaultContextId) {
				return { contextId: this.defaultContextId };
			}
			return undefined;
		}

		if (step.category === "pw:api") {
			if (isCreateContextStep(step)) {
				return this.takeCreateContext(step, options);
			}
			return this.takeApiCall(step, options.locationOverride);
		}

		if (step.category === "expect") {
			return this.takeExpectCall(step, options.locationOverride);
		}

		return undefined;
	}

	private takeCreateContext(
		step: TestStep,
		options: {
			locationOverride?: StepAttributionLocation;
			insideDefaultContextFixture?: boolean;
		},
	): StepAttributionMatch | undefined {
		const locatedInWrapper = isBrowserContextWrapperFile(step.location?.file);
		this.wrapperWasVisible ||= locatedInWrapper;

		if (locatedInWrapper) {
			const match = this.claim((entry) => entry.kind === "new-context");
			return match
				? { contextId: match.contextId, location: match.location }
				: undefined;
		}

		const location = options.locationOverride ?? step.location;
		if (location) {
			// Playwright's `Browser.newContext()` awaits internal hooks before
			// sending its channel call, so V8's async stack can report the
			// `await` column while our wrapper records the `.newContext(`
			// column on the same line. Prefer an exact location match and fall
			// back to matching the same file and line.
			const match =
				this.claim(
					(entry) =>
						entry.kind === "new-context" &&
						entry.location !== undefined &&
						this.isSameLocation(location, entry.location),
				) ??
				this.claim(
					(entry) =>
						entry.kind === "new-context" &&
						entry.location !== undefined &&
						this.isSameFileAndLine(location, entry.location),
				);
			return match ? { contextId: match.contextId } : undefined;
		}

		const match = this.claim(
			(entry) => entry.kind === "new-context" && entry.location === undefined,
		);
		if (match) {
			return { contextId: match.contextId };
		}
		if (options.insideDefaultContextFixture && this.defaultContextId) {
			return { contextId: this.defaultContextId };
		}
		return undefined;
	}

	private takeApiCall(
		step: TestStep,
		locationOverride: StepAttributionLocation | undefined,
	): StepAttributionMatch | undefined {
		const location = locationOverride ?? step.location;
		if (!location) {
			return this.takeBuiltInFixtureApiCall(step);
		}

		const candidates = this.unclaimed.filter(
			(entry) =>
				entry.kind === "call" &&
				!isExpectServerCall(entry) &&
				entry.location !== undefined &&
				this.isSameLocation(location, entry.location),
		);
		if (candidates.length === 0) {
			return undefined;
		}

		const preferred =
			candidates.length > 1 ? preferApiCandidate(step, candidates) : undefined;
		const match = preferred ?? candidates[0];
		this.unclaimed.splice(this.unclaimed.indexOf(match), 1);
		return {
			...(match.contextId ? { contextId: match.contextId } : {}),
			...(match.pageId ? { pageId: match.pageId } : {}),
		};
	}

	private takeBuiltInFixtureApiCall(
		step: TestStep,
	): StepAttributionMatch | undefined {
		let predicate: ((entry: RecordedStepAttribution) => boolean) | undefined;
		if (isCreatePageStep(step)) {
			predicate = (entry) =>
				entry.kind === "call" &&
				entry.location === undefined &&
				entry.method === "newPage" &&
				(entry.type === "BrowserContext" || entry.type === undefined);
		} else if (isCloseContextStep(step)) {
			predicate = (entry) =>
				entry.kind === "call" &&
				entry.location === undefined &&
				entry.method === "close" &&
				(entry.type === "BrowserContext" || entry.type === undefined);
		} else if (isClosePageStep(step)) {
			predicate = (entry) =>
				entry.kind === "call" &&
				entry.location === undefined &&
				entry.method === "close" &&
				entry.type === "Page";
		}

		if (!predicate) {
			return undefined;
		}

		const match = this.claim(predicate);
		return match
			? {
					...(match.contextId ? { contextId: match.contextId } : {}),
					...(match.pageId ? { pageId: match.pageId } : {}),
				}
			: undefined;
	}

	private takeExpectCall(
		step: TestStep,
		locationOverride: StepAttributionLocation | undefined,
	): StepAttributionMatch | undefined {
		const location = locationOverride ?? step.location;
		if (!location) {
			return undefined;
		}
		const match = this.claim(
			(entry) =>
				entry.kind === "call" &&
				isExpectServerCall(entry) &&
				entry.location !== undefined &&
				this.isSameLocation(location, entry.location),
		);
		return match
			? {
					...(match.contextId ? { contextId: match.contextId } : {}),
					...(match.pageId ? { pageId: match.pageId } : {}),
				}
			: undefined;
	}

	private claim(
		predicate: (entry: RecordedStepAttribution) => boolean,
	): RecordedStepAttribution | undefined {
		const index = this.unclaimed.findIndex(predicate);
		if (index === -1) {
			return undefined;
		}
		const [match] = this.unclaimed.splice(index, 1);
		return match;
	}

	private isSameLocation(
		stepLocation: StepAttributionLocation,
		recordedLocation: StepAttributionLocation,
	): boolean {
		return (
			stepLocation.column === recordedLocation.column &&
			this.isSameFileAndLine(stepLocation, recordedLocation)
		);
	}

	private isSameFileAndLine(
		stepLocation: StepAttributionLocation,
		recordedLocation: StepAttributionLocation,
	): boolean {
		const stepFile =
			this.rootDir && path.isAbsolute(stepLocation.file)
				? path.relative(this.rootDir, stepLocation.file)
				: stepLocation.file;
		return (
			stepLocation.line === recordedLocation.line &&
			withForwardSlashes(stepFile) === withForwardSlashes(recordedLocation.file)
		);
	}
}

export function isDefaultContextFixtureStep(step: TestStep): boolean {
	return (
		step.category === "fixture" &&
		(step.title === 'Fixture "context"' || step.title === "fixture: context")
	);
}

function isCreateContextStep(step: TestStep): boolean {
	return (
		step.title === "Create context" ||
		step.title === "browser.newContext" ||
		step.title.startsWith("browser.newContext(")
	);
}

function isCreatePageStep(step: TestStep): boolean {
	return (
		step.title === "Create page" ||
		step.title === "browserContext.newPage" ||
		step.title.startsWith("browserContext.newPage(")
	);
}

function isCloseContextStep(step: TestStep): boolean {
	return (
		step.title === "Close context" ||
		step.title === "browserContext.close" ||
		step.title.startsWith("browserContext.close(")
	);
}

function isClosePageStep(step: TestStep): boolean {
	return (
		step.title === "Close page" ||
		step.title === "page.close" ||
		step.title.startsWith("page.close(")
	);
}

function isExpectServerCall(entry: RecordedStepAttribution): boolean {
	return (
		(entry.type === "Frame" && entry.method === "expect") ||
		(entry.type === "Page" && entry.method === "expectScreenshot") ||
		(entry.type === undefined &&
			(entry.method === "expect" || entry.method === "expectScreenshot"))
	);
}

function preferApiCandidate(
	step: TestStep,
	candidates: RecordedStepAttribution[],
): RecordedStepAttribution | undefined {
	if (isCreatePageStep(step)) {
		return candidates.find(
			(entry) =>
				entry.method === "newPage" &&
				(entry.type === "BrowserContext" || entry.type === undefined),
		);
	}
	if (isCloseContextStep(step)) {
		return candidates.find(
			(entry) =>
				entry.method === "close" &&
				(entry.type === "BrowserContext" || entry.type === undefined),
		);
	}
	if (isClosePageStep(step)) {
		return candidates.find(
			(entry) => entry.method === "close" && entry.type === "Page",
		);
	}
	if (apiRequestStepCall(step)) {
		return candidates.find((entry) => entry.type === "APIRequestContext");
	}
	return undefined;
}

function withForwardSlashes(file: string): string {
	return file.replace(/\\/g, "/");
}
