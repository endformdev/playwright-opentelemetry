import type { CollectionItem, ListCollection } from "@zag-js/collection";
import * as combobox from "@zag-js/combobox";
import {
	mergeProps,
	normalizeProps,
	type PropTypes,
	useMachine,
} from "@zag-js/solid";
import {
	Show,
	createMemo,
	createUniqueId,
	omit,
	type Accessor,
} from "solid-js";
import { composeRefs } from "./compose-refs";
import { createContext } from "./create-context";
import { createSplitProps } from "./create-split-props";
import { environmentProps } from "./environment";
import { type HTMLProps, poly, type PolymorphicProps } from "./factory";
import { useFieldContext } from "./field";
import {
	PresenceProvider,
	splitPresenceProps,
	usePresence,
	usePresenceContext,
	type UsePresenceProps,
} from "./presence";
import { runIfFn } from "./run-if-fn";
import type { MaybeAccessor, Optional } from "./factory";

export type {
	HighlightChangeDetails,
	InputValueChangeDetails,
	OpenChangeDetails,
	SelectionDetails,
	ValueChangeDetails,
} from "@zag-js/combobox";

export interface UseComboboxProps<T extends CollectionItem> extends Optional<
	Omit<combobox.Props<T>, "collection" | "dir" | "getRootNode">,
	"id"
> {
	collection: ListCollection<T>;
}

export type UseComboboxReturn<T extends CollectionItem> = Accessor<
	combobox.Api<PropTypes, T>
>;

export interface ComboboxRootProps<T extends CollectionItem>
	extends
		UseComboboxProps<T>,
		Omit<
			HTMLProps<"div">,
			keyof UseComboboxProps<T> | keyof UsePresenceProps | "onSelect"
		>,
		UsePresenceProps,
		PolymorphicProps<"div"> {}

export interface ComboboxControlProps
	extends HTMLProps<"div">, PolymorphicProps<"div"> {}

export interface ComboboxTriggerProps
	extends HTMLProps<"button">, PolymorphicProps<"button"> {}

export interface ComboboxInputProps
	extends HTMLProps<"input">, PolymorphicProps<"input"> {}

export interface ComboboxPositionerProps
	extends HTMLProps<"div">, PolymorphicProps<"div"> {}

export interface ComboboxContentProps
	extends HTMLProps<"div">, PolymorphicProps<"div"> {}

export interface ComboboxListProps
	extends HTMLProps<"div">, PolymorphicProps<"div"> {}

export interface ComboboxItemProps
	extends HTMLProps<"div">, combobox.ItemProps, PolymorphicProps<"div"> {}

export interface ComboboxItemTextProps
	extends HTMLProps<"span">, PolymorphicProps<"span"> {}

export interface ComboboxItemIndicatorProps
	extends HTMLProps<"div">, PolymorphicProps<"div"> {}

export const Combobox = {
	Root,
	Control,
	Input,
	Trigger,
	Positioner,
	Content,
	List,
	Item,
	ItemText,
	ItemIndicator,
};

export function useCombobox<T extends CollectionItem>(
	props: MaybeAccessor<UseComboboxProps<T>>,
): UseComboboxReturn<T> {
	const id = createUniqueId();
	const field = useFieldContext();

	const machineProps = createMemo(() => ({
		id,
		ids: {
			label: field?.().ids.label,
			input: field?.().ids.control,
		},
		disabled: field?.().disabled,
		readOnly: field?.().readOnly,
		required: field?.().required,
		invalid: field?.().invalid,
		...environmentProps,
		...runIfFn(props),
	}));

	const service = useMachine(combobox.machine, machineProps);

	return createMemo(() =>
		combobox.connect<PropTypes, T>(service, normalizeProps),
	);
}

function Root<T extends CollectionItem>(props: ComboboxRootProps<T>) {
	const [presenceProps, comboboxProps] = splitPresenceProps(props);
	const [useComboboxProps, localProps] = createSplitProps<
		UseComboboxProps<T>
	>()(comboboxProps, [
		"allowCustomValue",
		"alwaysSubmitOnEnter",
		"autoFocus",
		"closeOnSelect",
		"collection",
		"defaultHighlightedValue",
		"defaultInputValue",
		"defaultOpen",
		"defaultValue",
		"disabled",
		"form",
		"highlightedValue",
		"id",
		"inline",
		"ids",
		"inputBehavior",
		"inputValue",
		"invalid",
		"loading",
		"loopFocus",
		"multiple",
		"name",
		"navigate",
		"onFocusOutside",
		"onHighlightChange",
		"onInputValueChange",
		"onInteractOutside",
		"onOpenChange",
		"onPointerDownOutside",
		"onValueChange",
		"onSelect",
		"open",
		"openOnChange",
		"openOnClick",
		"openOnKeyPress",
		"placeholder",
		"popupType",
		"positioning",
		"readOnly",
		"required",
		"scrollToIndexFn",
		"selectionBehavior",
		"translations",
		"value",
	]);
	const api = useCombobox(useComboboxProps);
	const apiPresence = usePresence(
		createMemo(() =>
			mergeProps(presenceProps, () => ({ present: api().open })),
		),
	);
	const mergedProps = createMemo(() =>
		mergeProps(() => api().getRootProps(), omit(localProps, "children")),
	);

	return (
		<ComboboxProvider value={api}>
			<PresenceProvider value={apiPresence}>
				<poly.div {...mergedProps()}>{localProps.children}</poly.div>
			</PresenceProvider>
		</ComboboxProvider>
	);
}

function Control(props: ComboboxControlProps) {
	const api = useComboboxContext();
	const mergedProps = createMemo(() =>
		mergeProps(() => api().getControlProps(), omit(props, "children")),
	);

	return <poly.div {...mergedProps()}>{props.children}</poly.div>;
}

function Input(props: ComboboxInputProps) {
	const api = useComboboxContext();
	const mergedProps = createMemo(() =>
		mergeProps(() => api().getInputProps(), props),
	);
	const field = useFieldContext();

	return (
		<poly.input
			aria-describedby={field?.().ariaDescribedby}
			{...mergedProps()}
		/>
	);
}

function Trigger(props: ComboboxTriggerProps) {
	const api = useComboboxContext();
	// Keep children out of the reactive props merge, or every machine api change
	// remounts them and cancels clicks.
	const mergedProps = createMemo(() =>
		mergeProps(() => api().getTriggerProps(), omit(props, "children")),
	);

	return <poly.button {...mergedProps()}>{props.children}</poly.button>;
}

function Positioner(props: ComboboxPositionerProps) {
	const api = useComboboxContext();
	const presenceApi = usePresenceContext();
	const mergedProps = createMemo(() =>
		mergeProps(() => api().getPositionerProps(), omit(props, "children")),
	);

	return (
		<Show when={!presenceApi().unmounted}>
			<poly.div {...mergedProps()}>{props.children}</poly.div>
		</Show>
	);
}

function Content(props: ComboboxContentProps) {
	const api = useComboboxContext();
	const presenceApi = usePresenceContext();
	const mergedProps = createMemo(() =>
		mergeProps(
			() => api().getContentProps(),
			() => presenceApi().presenceProps,
			omit(props, "children"),
		),
	);

	return (
		<Show when={!presenceApi().unmounted}>
			<poly.div
				{...mergedProps()}
				ref={composeRefs(presenceApi().ref, props.ref)}
			>
				{props.children}
			</poly.div>
		</Show>
	);
}

function List(props: ComboboxListProps) {
	const api = useComboboxContext();
	const mergedProps = createMemo(() =>
		mergeProps(() => api().getListProps(), omit(props, "children")),
	);

	return <poly.div {...mergedProps()}>{props.children}</poly.div>;
}

function Item(props: ComboboxItemProps) {
	const [itemProps, localProps] = createSplitProps<combobox.ItemProps>()(
		props,
		["item", "persistFocus"],
	);
	const api = useComboboxContext();
	const mergedProps = createMemo(() =>
		mergeProps(
			() => api().getItemProps(itemProps),
			omit(localProps, "children"),
		),
	);

	return (
		<ComboboxItemPropsProvider value={itemProps}>
			<poly.div {...mergedProps()}>{localProps.children}</poly.div>
		</ComboboxItemPropsProvider>
	);
}

function ItemText(props: ComboboxItemTextProps) {
	const api = useComboboxContext();
	const itemProps = useComboboxItemPropsContext();
	const mergedProps = createMemo(() =>
		mergeProps(
			() => api().getItemTextProps(itemProps),
			omit(props, "children"),
		),
	);

	return <poly.span {...mergedProps()}>{props.children}</poly.span>;
}

function ItemIndicator(props: ComboboxItemIndicatorProps) {
	const api = useComboboxContext();
	const itemProps = useComboboxItemPropsContext();
	const mergedProps = createMemo(() =>
		mergeProps(
			() => api().getItemIndicatorProps(itemProps),
			omit(props, "children"),
		),
	);

	return <poly.div {...mergedProps()}>{props.children}</poly.div>;
}

const [ComboboxProvider, useComboboxContext] = createContext<
	UseComboboxReturn<CollectionItem>
>({
	hookName: "useComboboxContext",
	providerName: "<ComboboxProvider />",
});

const [ComboboxItemPropsProvider, useComboboxItemPropsContext] =
	createContext<combobox.ItemProps>({
		hookName: "useComboboxItemPropsContext",
		providerName: "<ComboboxItemPropsProvider />",
	});
