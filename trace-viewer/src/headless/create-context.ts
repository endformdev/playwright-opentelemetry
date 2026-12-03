import { hasProp, isFunction } from "@zag-js/utils";
import {
	type Context,
	createContext as createSolidContext,
	useContext as useSolidContext,
} from "solid-js";

export interface CreateContextOptions<T> {
	strict?: boolean;
	hookName?: string;
	providerName?: string;
	errorMessage?: string;
	defaultValue?: T;
}

export type CreateContextReturn<T> = [Context<T>, () => T, Context<T>];

export function createContext<T>(
	options: CreateContextOptions<T> = {},
): CreateContextReturn<T> {
	const {
		strict = true,
		hookName = "useContext",
		providerName = "Provider",
		errorMessage,
		defaultValue,
	} = options;

	// Solid's useContext throws without a usable default, so a sentinel default
	// leaves the strict or lenient decision to this helper.
	const DEFAULT_SENTINEL = Symbol("no default value");
	const Context = createSolidContext<T | undefined | symbol>(
		defaultValue === undefined ? DEFAULT_SENTINEL : defaultValue,
	);

	function useContext() {
		const context = useSolidContext(Context);

		if (context === DEFAULT_SENTINEL) {
			if (strict) {
				const error = new Error(
					errorMessage ??
						`${hookName} returned \`undefined\`. Seems you forgot to wrap component within ${providerName}`,
				);
				error.name = "ContextError";
				if (
					hasProp(Error, "captureStackTrace") &&
					isFunction(Error.captureStackTrace)
				) {
					Error.captureStackTrace(error, useContext);
				}
				throw error;
			}
			return undefined;
		}

		return context;
	}

	return [Context, useContext, Context] as CreateContextReturn<T>;
}
