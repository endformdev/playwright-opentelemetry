import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import type { TestInfo } from "@playwright/test";
import type { ResolvedPlaywrightOpentelemetryConfig } from "../shared/config";
import { filterRetainedDestinations } from "../shared/destinations";
import type { FixtureHandoffTestInfo } from "../shared/fixture-handoff";
import {
	type PlaywrightTraceOption,
	shouldRetainPlaywrightTrace,
} from "../shared/playwright-trace";

export type AnyFunction = Function;

export type InvisibleWrapperFactory = <Call>(
	original: AnyFunction,
	begin: (args: unknown[]) => Call,
	end: (call: Call, result: unknown) => unknown,
) => AnyFunction;

export type AsyncInvisibleWrapperFactory = <Call>(
	original: AnyFunction,
	begin: (args: unknown[]) => Call,
	leaveSync: () => void,
	end: (call: Call, error: unknown) => void,
) => AnyFunction;

export interface CapturedCallLocation {
	file: string;
	line: number;
	column: number;
}

/**
 * Compiles a wrapper factory whose frames carry a `node:` filename so
 * Playwright omits them when computing step locations. `begin` and `end` are
 * not on the stack while `original` runs.
 */
export function createInvisibleWrapperFactory(
	filename: string,
): InvisibleWrapperFactory {
	return vm.compileFunction(
		`return function (...args) {
	const call = begin(args);
	let result;
	try {
		result = Reflect.apply(original, this, args);
	} catch (error) {
		end(call, undefined);
		throw error;
	}
	return end(call, result);
};`,
		["original", "begin", "end"],
		{ filename },
	) as InvisibleWrapperFactory;
}

/**
 * Compiles an `async` wrapper factory with a `node:` filename. Using `await`
 * inside an `async` wrapper keeps a single promise reaction on `original`'s
 * returned promise, preserving V8's zero-cost async stack traces for
 * Playwright methods that capture their stack after an `await` (such as
 * `Browser.newContext`).
 */
export function createAsyncInvisibleWrapperFactory(
	filename: string,
): AsyncInvisibleWrapperFactory {
	return vm.compileFunction(
		`return async function (...args) {
	const call = begin(args);
	let promise;
	try {
		promise = Reflect.apply(original, this, args);
	} catch (error) {
		leaveSync();
		end(call, error);
		throw error;
	}
	leaveSync();
	try {
		const value = await promise;
		end(call, undefined);
		return value;
	} catch (error) {
		end(call, error);
		throw error;
	}
};`,
		["original", "begin", "leaveSync", "end"],
		{ filename },
	) as AsyncInvisibleWrapperFactory;
}

const STACK_FRAME_LOCATION = /^\s*at (?:.*? \()?(.+?):(\d+):(\d+)\)?$/;
const PLAYWRIGHT_PACKAGE_FILE =
	/[/\\]node_modules[/\\](?:playwright|playwright-core|@playwright[/\\]test)[/\\]/;

/**
 * Collects user call-site frames below `wrapperFile`, skipping Playwright
 * package frames and non-absolute frames.
 */
export function captureCallFrames(
	wrapperFile: string,
	rootDir: string,
	options: { maxFrames?: number; forwardSlashes?: boolean } = {},
): CapturedCallLocation[] {
	const maxFrames = options.maxFrames ?? 1;
	const stackTraceLimit = Error.stackTraceLimit;
	Error.stackTraceLimit = Math.max(stackTraceLimit, 20);
	const stack = new Error().stack?.split("\n") ?? [];
	Error.stackTraceLimit = stackTraceLimit;

	const wrapperIndex = stack.findIndex((line) => line.includes(wrapperFile));
	if (wrapperIndex === -1) {
		return [];
	}

	const frames: CapturedCallLocation[] = [];
	for (const line of stack.slice(wrapperIndex + 1)) {
		const match = STACK_FRAME_LOCATION.exec(line);
		if (!match) {
			continue;
		}
		const file = match[1].startsWith("file://")
			? fileURLToPath(match[1])
			: match[1];
		if (!path.isAbsolute(file) || PLAYWRIGHT_PACKAGE_FILE.test(file)) {
			continue;
		}
		const relative = path.relative(rootDir, file);
		frames.push({
			file: options.forwardSlashes ? relative.replace(/\\/g, "/") : relative,
			line: Number(match[2]),
			column: Number(match[3]),
		});
		if (frames.length >= maxFrames) {
			break;
		}
	}
	return frames;
}

export type FixtureHandoffRetentionOptions = {
	trace: PlaywrightTraceOption | undefined;
	testInfo: FixtureHandoffTestInfo &
		Pick<TestInfo, "attach" | "expectedStatus" | "status">;
};

/**
 * Returns true if any configured destination or local trace ZIP retains this
 * test attempt.
 */
export function shouldRetainFixtureHandoff(
	config: ResolvedPlaywrightOpentelemetryConfig,
	options: FixtureHandoffRetentionOptions,
): boolean {
	const retainsTrace = (trace: PlaywrightTraceOption | null) =>
		shouldRetainPlaywrightTrace(trace ?? options.trace, options.testInfo);
	return (
		(config.storeTraceZip && retainsTrace(config.trace)) ||
		[config.otlpDestinations, config.playwrightTraceApiDestinations].some(
			(destinations) =>
				filterRetainedDestinations(destinations, config.trace, retainsTrace)
					.length > 0,
		)
	);
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { then?: unknown }).then === "function"
	);
}
