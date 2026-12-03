import { createEffect } from "solid-js";

type PossibleRef<T> =
	| T
	| ((el: any) => void)
	| readonly PossibleRef<T>[]
	| undefined;

function setRefs<T>(refs: PossibleRef<T>[], node: T | null) {
	for (const ref of refs) {
		if (typeof ref === "function") {
			(ref as (el: T | null) => void)(node);
		}
	}
}

export function composeRefs(...refs: PossibleRef<unknown>[]) {
	let node: unknown = null;
	createEffect(
		() => undefined,
		() => setRefs(refs, node),
	);
	return (el: unknown) => {
		node = el;
		setRefs(refs, el);
	};
}
