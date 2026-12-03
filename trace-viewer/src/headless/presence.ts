import * as presence from "@zag-js/presence";
import { normalizeProps, useMachine } from "@zag-js/solid";
import {
	type Accessor,
	createEffect,
	createMemo,
	createSignal,
} from "solid-js";
import { createContext } from "./create-context";
import { createSplitProps } from "./create-split-props";
import { runIfFn } from "./run-if-fn";
import type { MaybeAccessor, Optional } from "./factory";

export interface RenderStrategyProps {
	lazyMount?: boolean;
	unmountOnExit?: boolean;
}

export interface UsePresenceProps
	extends Optional<presence.Props, "present">, RenderStrategyProps {
	skipAnimationOnMount?: boolean;
}

export interface PresenceState {
	unmounted: boolean;
	present: boolean;
	ref: (node: Element | null) => void;
	presenceProps: {
		hidden: boolean;
		"data-state": "open" | "closed" | undefined;
	};
}

export type UsePresenceReturn = Accessor<PresenceState>;

export function usePresence(
	props: MaybeAccessor<UsePresenceProps>,
): UsePresenceReturn {
	const [wasEverPresent, setWasEverPresent] = createSignal(false);

	const strategy = createMemo(() => splitRenderStrategyProps(runIfFn(props)));

	const service = useMachine(presence.machine, props);
	const api = createMemo(() => presence.connect(service, normalizeProps));

	createEffect(
		() => api().present,
		(present) => {
			if (present) {
				setWasEverPresent(true);
			}
		},
	);

	const setNode = (node: Element | null) => {
		if (!node) {
			return;
		}
		service.send({ type: "NODE.SET", node });
	};

	// A stable object with reactive getters: a new object per recompute would
	// remount consumers' children and break ref-based consumers.
	const state: PresenceState = {
		get unmounted() {
			return isUnmounted(api().present, wasEverPresent(), strategy()[0]);
		},
		get present() {
			return api().present;
		},
		ref: setNode,
		get presenceProps() {
			return {
				hidden: !api().present,
				"data-state": presenceState(api().skip, strategy()[1]),
			};
		},
	};

	return () => state;
}

export const [PresenceProvider, usePresenceContext] =
	createContext<UsePresenceReturn>({
		hookName: "usePresenceContext",
		providerName: "<PresenceProvider />",
	});

export function splitPresenceProps<T extends UsePresenceProps>(props: T) {
	return createSplitProps<UsePresenceProps>()(props, [
		"immediate",
		"lazyMount",
		"onEnterComplete",
		"onExitComplete",
		"present",
		"skipAnimationOnMount",
		"unmountOnExit",
	]);
}

export const [RenderStrategyProvider, useRenderStrategyContext] =
	createContext<RenderStrategyProps>({
		hookName: "useRenderStrategyContext",
		providerName: "<RenderStrategyProvider />",
	});

export function splitRenderStrategyProps<T extends RenderStrategyProps>(
	props: T,
) {
	return createSplitProps<RenderStrategyProps>()(props, [
		"lazyMount",
		"unmountOnExit",
	]);
}

function isUnmounted(
	present: boolean,
	wasEverPresent: boolean,
	strategy: RenderStrategyProps,
): boolean {
	if (present) {
		return false;
	}
	if (!wasEverPresent) {
		return strategy.lazyMount === true;
	}
	return strategy.unmountOnExit === true;
}

function presenceState(
	skip: boolean,
	props: { skipAnimationOnMount?: boolean; present?: boolean },
): "open" | "closed" | undefined {
	if (skip && props.skipAnimationOnMount) {
		return undefined;
	}
	if (props.present) {
		return "open";
	}
	return "closed";
}

export function ariaControls(unmounted: boolean): null | undefined {
	if (unmounted) {
		return null;
	}
	return undefined;
}
