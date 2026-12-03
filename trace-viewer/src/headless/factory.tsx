import { type ComponentProps, type JSX, Dynamic } from "@solidjs/web";
import { type Accessor, omit, untrack } from "solid-js";

export type Assign<T, U> = Omit<T, keyof U> & U;
export type Optional<T, K extends keyof T> = Pick<Partial<T>, K> & Omit<T, K>;
export type MaybeAccessor<T> = Accessor<T> | T;

type ElementType = keyof JSX.IntrinsicElements;

type ParentProps = () => JSX.HTMLAttributes<any>;

export interface PolymorphicProps<_T extends ElementType> {
	asChild?: (props: ParentProps) => JSX.Element;
}

export type HTMLProps<E extends ElementType> = JSX.IntrinsicElements[E];

type PolymorphicComponentProps<E extends ElementType> = Assign<
	ComponentProps<E>,
	PolymorphicProps<E>
>;

type PolymorphicComponent<E extends ElementType> = (
	props: PolymorphicComponentProps<E>,
) => JSX.Element;

type PolymorphicElements = {
	[E in ElementType]: PolymorphicComponent<E>;
};

function withAsChild<T extends ElementType>(
	component: T,
): PolymorphicComponent<T> {
	// Keep the body free of element-wrapping memos: a new memo per render
	// remounts the subtree, which breaks ref-based consumers like the
	// dismissable layer.
	return (props) => {
		const asChild = untrack(() => props.asChild);

		if (asChild) {
			const restProps = omit(
				props as Record<string, unknown>,
				"asChild",
				"ref",
			) as JSX.HTMLAttributes<any>;
			return asChild(() => restProps);
		}

		return (
			<Dynamic
				component={component}
				{...(omit(
					props as Record<string, unknown>,
					"asChild",
				) as ComponentProps<T>)}
			/>
		);
	};
}

const cache = new Map<ElementType, PolymorphicComponent<ElementType>>();

export const poly = new Proxy({} as PolymorphicElements, {
	get(_target, element: ElementType) {
		const cached = cache.get(element);
		if (cached) {
			return cached;
		}
		const created = withAsChild(element);
		cache.set(element, created);
		return created;
	},
});
