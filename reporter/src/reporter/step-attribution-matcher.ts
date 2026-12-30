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
			return this.takeApiCall(step);
		}

		if (step.category === "expect") {
			return this.takeExpectCall(step);
		}

		return undefined;
	}

	private takeCreateContext(
		step: TestStep,
		options: {
			insideDefaultContextFixture?: boolean;
		},
	): StepAttributionMatch | undefined {
		const stepStartMs = stepStartTimeMs(step);
		const locatedInWrapper = isBrowserContextWrapperFile(step.location?.file);
		this.wrapperWasVisible ||= locatedInWrapper;

		if (locatedInWrapper) {
			const match = this.claimClosest(
				this.unclaimed.filter((entry) => entry.kind === "new-context"),
				stepStartMs,
			);
			return match
				? { contextId: match.contextId, location: match.location }
				: undefined;
		}

		if (step.location) {
			const stepLocation = step.location;
			const exactCandidates = this.unclaimed.filter(
				(entry) =>
					entry.kind === "new-context" &&
					entry.location !== undefined &&
					this.isSameLocation(stepLocation, entry.location),
			);
			// When browser-level server instrumentation is unavailable (e.g.
			// remote browsers), the JS wrapper records `.newContext(` while
			// Playwright's async stack can report `await` on the same line.
			const candidates =
				exactCandidates.length > 0
					? exactCandidates
					: this.unclaimed.filter(
							(entry) =>
								entry.kind === "new-context" &&
								entry.location !== undefined &&
								this.isSameFileAndLine(stepLocation, entry.location),
						);
			const match = this.claimClosest(candidates, stepStartMs);
			return match ? { contextId: match.contextId } : undefined;
		}

		const locationless = this.unclaimed.filter(
			(entry) => entry.kind === "new-context" && entry.location === undefined,
		);
		if (options.insideDefaultContextFixture && this.defaultContextId) {
			const defaultCandidates = locationless.filter(
				(entry) => entry.contextId === this.defaultContextId,
			);
			const match = this.claimClosest(
				defaultCandidates.length > 0 ? defaultCandidates : locationless,
				stepStartMs,
			);
			return { contextId: match?.contextId ?? this.defaultContextId };
		}

		// A user location-less `Create context` (for example an unawaited
		// promise awaited later) must not steal the default `context` fixture's
		// entry if `Fixture "context"` has not been visited yet.
		const nonDefaultCandidates = this.defaultContextId
			? locationless.filter(
					(entry) => entry.contextId !== this.defaultContextId,
				)
			: locationless;
		const match = this.claimClosest(nonDefaultCandidates, stepStartMs);
		return match ? { contextId: match.contextId } : undefined;
	}

	private takeApiCall(step: TestStep): StepAttributionMatch | undefined {
		const stepStartMs = stepStartTimeMs(step);
		if (!step.location) {
			return this.takeBuiltInFixtureApiCall(step, stepStartMs);
		}

		const stepLocation = step.location;
		const candidates = this.unclaimed.filter(
			(entry) =>
				entry.kind === "call" &&
				!isExpectServerCall(entry) &&
				entry.location !== undefined &&
				this.isSameLocation(stepLocation, entry.location),
		);
		if (candidates.length > 0) {
			const preferred =
				candidates.length > 1 ? preferApiCandidates(step, candidates) : [];
			const match = this.claimClosest(
				preferred.length > 0 ? preferred : candidates,
				stepStartMs,
			);
			return match ? toMatch(match) : undefined;
		}

		// `browser.newPage()` runs in one API zone: Playwright reports a `Create
		// page` step whose outer server call is `Browser.newContext` (captured as
		// `kind: "new-context"` with the created page linked from its internal
		// `BrowserContext.newPage` call).
		if (isCreatePageStep(step)) {
			const exactNewContext = this.unclaimed.filter(
				(entry) =>
					entry.kind === "new-context" &&
					entry.location !== undefined &&
					this.isSameLocation(stepLocation, entry.location),
			);
			const newContextCandidates =
				exactNewContext.length > 0
					? exactNewContext
					: this.unclaimed.filter(
							(entry) =>
								entry.kind === "new-context" &&
								entry.location !== undefined &&
								this.isSameFileAndLine(stepLocation, entry.location),
						);
			const match = this.claimClosest(newContextCandidates, stepStartMs);
			return match ? toMatch(match) : undefined;
		}

		return undefined;
	}

	private takeBuiltInFixtureApiCall(
		step: TestStep,
		stepStartMs: number | undefined,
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

		const match = this.claimClosest(
			this.unclaimed.filter(predicate),
			stepStartMs,
		);
		return match ? toMatch(match) : undefined;
	}

	private takeExpectCall(step: TestStep): StepAttributionMatch | undefined {
		if (!step.location) {
			return undefined;
		}
		const stepLocation = step.location;
		const stepStartMs = stepStartTimeMs(step);
		const exactCandidates = this.unclaimed.filter(
			(entry) =>
				entry.kind === "call" &&
				isExpectServerCall(entry) &&
				entry.location !== undefined &&
				this.isSameLocation(stepLocation, entry.location),
		);
		// `toHaveScreenshot` awaits loading the baseline file before sending
		// `Page.expectScreenshot`, so V8's async stack can report the `await`
		// column while the expect step reports `.toHaveScreenshot(` on the same
		// line.
		const candidates =
			exactCandidates.length > 0
				? exactCandidates
				: this.unclaimed.filter(
						(entry) =>
							entry.kind === "call" &&
							isExpectServerCall(entry) &&
							entry.location !== undefined &&
							this.isSameFileAndLine(stepLocation, entry.location),
					);
		const match = this.claimClosest(candidates, stepStartMs);
		return match ? toMatch(match) : undefined;
	}

	/**
	 * Claims the candidate whose recorded `startTime` is closest to
	 * `stepStartMs` (breaking ties by original call order), so concurrent actors
	 * sharing a helper function match their own steps even when the reporter
	 * walks the step tree in a different order than server calls arrived.
	 */
	private claimClosest(
		candidates: RecordedStepAttribution[],
		stepStartMs: number | undefined,
	): RecordedStepAttribution | undefined {
		if (candidates.length === 0) {
			return undefined;
		}

		let chosen = candidates[0];
		if (candidates.length > 1 && stepStartMs !== undefined) {
			let bestDelta = Number.POSITIVE_INFINITY;
			for (const candidate of candidates) {
				if (candidate.startTime === undefined) {
					continue;
				}
				const delta = Math.abs(candidate.startTime - stepStartMs);
				if (delta < bestDelta) {
					bestDelta = delta;
					chosen = candidate;
				}
			}
		}

		const index = this.unclaimed.indexOf(chosen);
		if (index !== -1) {
			this.unclaimed.splice(index, 1);
		}
		return chosen;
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

function toMatch(entry: RecordedStepAttribution): StepAttributionMatch {
	return {
		...(entry.contextId ? { contextId: entry.contextId } : {}),
		...(entry.pageId ? { pageId: entry.pageId } : {}),
	};
}

function stepStartTimeMs(step: TestStep): number | undefined {
	if (!(step.startTime instanceof Date)) {
		return undefined;
	}
	const time = step.startTime.getTime();
	return Number.isFinite(time) ? time : undefined;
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
		step.title.startsWith("browserContext.newPage(") ||
		step.title === "browser.newPage" ||
		step.title.startsWith("browser.newPage(")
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

function preferApiCandidates(
	step: TestStep,
	candidates: RecordedStepAttribution[],
): RecordedStepAttribution[] {
	if (isCreatePageStep(step)) {
		return candidates.filter(
			(entry) =>
				entry.method === "newPage" &&
				(entry.type === "BrowserContext" || entry.type === undefined),
		);
	}
	if (isCloseContextStep(step)) {
		return candidates.filter(
			(entry) =>
				entry.method === "close" &&
				(entry.type === "BrowserContext" || entry.type === undefined),
		);
	}
	if (isClosePageStep(step)) {
		return candidates.filter(
			(entry) => entry.method === "close" && entry.type === "Page",
		);
	}
	if (apiRequestStepCall(step)) {
		return candidates.filter((entry) => entry.type === "APIRequestContext");
	}
	return [];
}

function withForwardSlashes(file: string): string {
	return file.replace(/\\/g, "/");
}
