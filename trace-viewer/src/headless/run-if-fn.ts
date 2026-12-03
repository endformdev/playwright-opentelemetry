import type { MaybeAccessor } from "./factory";

export function runIfFn<T>(value: MaybeAccessor<T>): T {
	if (typeof value === "function") {
		return (value as () => T)();
	}
	return value as T;
}
