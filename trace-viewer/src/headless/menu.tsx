import type { JSX } from "@solidjs/web";
import * as menu from "@zag-js/menu";
import {
	mergeProps,
	normalizeProps,
	type PropTypes,
	useMachine,
} from "@zag-js/solid";
import {
	type Accessor,
	createEffect,
	createMemo,
	createUniqueId,
	omit,
	onSettled,
	Show,
	untrack,
} from "solid-js";
import { composeRefs } from "./compose-refs";
import { createContext } from "./create-context";
import { createSplitProps } from "./create-split-props";
import { environmentProps } from "./environment";
import { type HTMLProps, poly, type PolymorphicProps } from "./factory";
import {
	ariaControls,
	PresenceProvider,
	splitPresenceProps,
	usePresence,
	usePresenceContext,
	type UsePresenceProps,
} from "./presence";
import { runIfFn } from "./run-if-fn";
import type { Assign, MaybeAccessor, Optional } from "./factory";

export type {
	HighlightChangeDetails,
	OpenChangeDetails,
	SelectionDetails,
} from "@zag-js/menu";

export interface UseMenuProps extends Optional<
	Omit<menu.Props, "dir" | "getRootNode">,
	"id"
> {}

export interface UseMenuReturn {
	api: Accessor<menu.Api<PropTypes>>;
	service: menu.Service;
}

export interface MenuRootProps extends UseMenuProps, UsePresenceProps {
	children?: JSX.Element;
}

export interface MenuTriggerProps extends Assign<
	HTMLProps<"button">,
	menu.TriggerProps & PolymorphicProps<"button">
> {}

export interface MenuPositionerProps
	extends HTMLProps<"div">, PolymorphicProps<"div"> {}

export interface MenuContentProps
	extends HTMLProps<"div">, PolymorphicProps<"div"> {}

interface ItemBaseProps extends menu.ItemProps {
	onSelect?: VoidFunction;
}

export interface MenuItemProps extends Assign<
	HTMLProps<"div">,
	ItemBaseProps & PolymorphicProps<"div">
> {}

export interface MenuTriggerItemProps
	extends HTMLProps<"div">, PolymorphicProps<"div"> {}

export interface MenuSeparatorProps
	extends HTMLProps<"hr">, PolymorphicProps<"hr"> {}

export interface MenuItemGroupProps
	extends HTMLProps<"div">, PolymorphicProps<"div"> {}

export interface MenuItemGroupLabelProps
	extends HTMLProps<"div">, PolymorphicProps<"div"> {}

export interface MenuCheckboxItemProps extends Assign<
	HTMLProps<"div">,
	Omit<menu.OptionItemProps, "type"> & PolymorphicProps<"div">
> {}

export interface MenuRadioItemGroupProps extends Assign<
	HTMLProps<"div">,
	{
		value?: string;
		onValueChange?: (details: { value: string }) => void;
	} & PolymorphicProps<"div">
> {}

export interface MenuRadioItemProps extends Assign<
	HTMLProps<"div">,
	Omit<menu.OptionItemProps, "type" | "checked" | "onCheckedChange"> &
		PolymorphicProps<"div">
> {}

export interface MenuItemIndicatorProps
	extends HTMLProps<"div">, PolymorphicProps<"div"> {}

export interface MenuItemTextProps
	extends HTMLProps<"div">, PolymorphicProps<"div"> {}

export const Menu = {
	Root,
	Trigger,
	Positioner,
	Content,
	Item,
	TriggerItem,
	Separator,
	ItemGroup,
	ItemGroupLabel,
	CheckboxItem,
	RadioItemGroup,
	RadioItem,
	ItemIndicator,
	ItemText,
};

export function useMenu(props?: MaybeAccessor<UseMenuProps>): UseMenuReturn {
	const id = createUniqueId();

	const machineProps = createMemo(() => ({
		id,
		...environmentProps,
		...runIfFn<UseMenuProps | undefined>(props),
	}));

	const service = useMachine(menu.machine, machineProps);
	const api = createMemo(() => menu.connect(service, normalizeProps));

	return { api, service };
}

function Root(props: MenuRootProps) {
	const [presenceProps, menuProps] = splitPresenceProps(props);
	const [useMenuProps, localProps] = createSplitProps<UseMenuProps>()(
		menuProps,
		[
			"anchorPoint",
			"autoHighlight",
			"aria-label",
			"closeOnSelect",
			"collection",
			"defaultHighlightedValue",
			"defaultOpen",
			"finalFocusEl",
			"highlightedValue",
			"id",
			"ids",
			"initialFocusEl",
			"loopFocus",
			"menubar",
			"navigate",
			"onEscapeKeyDown",
			"onFocusOutside",
			"onHighlightChange",
			"onInteractOutside",
			"onOpenChange",
			"onPointerDownOutside",
			"onRequestDismiss",
			"onSelect",
			"open",
			"popupType",
			"positioning",
			"scrollToIndexFn",
			"typeahead",
			"triggerValue",
			"defaultTriggerValue",
			"onTriggerValueChange",
		],
	);

	const parentApi = useMenuContext();
	const parentMachine = useMenuMachineContext();
	const menuReturn = useMenu(useMenuProps);
	const presenceApi = usePresence(
		createMemo(() =>
			mergeProps(presenceProps, () => ({ present: menuReturn.api().open })),
		),
	);

	onSettled(() => {
		if (!parentMachine) {
			return;
		}
		parentApi?.().setChild(menuReturn.service);
		menuReturn.api().setParent(parentMachine);
	});

	const triggerItemContext = () =>
		parentApi?.().getTriggerItemProps(menuReturn.api());

	return (
		<MenuTriggerItemProvider value={triggerItemContext}>
			<MenuMachineProvider value={menuReturn.service}>
				<MenuProvider value={menuReturn.api}>
					<PresenceProvider value={presenceApi}>
						{localProps.children}
					</PresenceProvider>
				</MenuProvider>
			</MenuMachineProvider>
		</MenuTriggerItemProvider>
	);
}

function Trigger(props: MenuTriggerProps) {
	const [triggerProps, localProps] = createSplitProps<menu.TriggerProps>()(
		props,
		["value"],
	);
	const api = useMenuContext();
	const presenceApi = usePresenceContext();
	const mergedProps = createMemo(() =>
		mergeProps(
			() => api().getTriggerProps(triggerProps),
			() => ({ "aria-controls": ariaControls(presenceApi().unmounted) }),
			omit(localProps, "children"),
		),
	);

	return <poly.button {...mergedProps()}>{localProps.children}</poly.button>;
}

function Positioner(props: MenuPositionerProps) {
	const api = useMenuContext();
	const presence = usePresenceContext();
	// Keep children out of the reactive props merge, or every props update
	// remounts the content and the dismissable layer closes the menu.
	const mergedProps = createMemo(() =>
		mergeProps(() => api().getPositionerProps(), omit(props, "children")),
	);

	return (
		<Show when={!presence().unmounted}>
			<poly.div {...mergedProps()}>{props.children}</poly.div>
		</Show>
	);
}

function Content(props: MenuContentProps) {
	const api = useMenuContext();
	const presence = usePresenceContext();
	const mergedProps = createMemo(() =>
		mergeProps(
			() => api().getContentProps(),
			() => presence().presenceProps,
			omit(props, "children"),
		),
	);

	return (
		<Show when={!presence().unmounted}>
			<poly.div {...mergedProps()} ref={composeRefs(presence().ref, props.ref)}>
				{props.children}
			</poly.div>
		</Show>
	);
}

function Item(props: MenuItemProps) {
	const [itemProps, localProps] = createSplitProps<ItemBaseProps>()(props, [
		"closeOnSelect",
		"disabled",
		"value",
		"valueText",
		"onSelect",
	]);
	const api = useMenuContext();
	const mergedProps = createMemo(() =>
		mergeProps(
			() => api().getItemProps(itemProps),
			omit(localProps, "children"),
		),
	);
	const itemState = createMemo(() => api().getItemState(itemProps));

	createEffect(
		() => [itemState().id, itemProps.onSelect, api()] as const,
		([id, onSelect, api]) => {
			const cleanup = api.addItemListener({
				id,
				onSelect,
			});
			return () => cleanup?.();
		},
	);

	return <poly.div {...mergedProps()}>{localProps.children}</poly.div>;
}

function TriggerItem(props: MenuTriggerItemProps) {
	const getTriggerItemProps = useMenuTriggerItemContext();
	const mergedProps = createMemo(() =>
		mergeProps(() => getTriggerItemProps?.(), omit(props, "children")),
	);

	return <poly.div {...mergedProps()}>{props.children}</poly.div>;
}

function Separator(props: MenuSeparatorProps) {
	const api = useMenuContext();
	const mergedProps = createMemo(() =>
		mergeProps(() => api().getSeparatorProps(), props),
	);

	return <poly.hr {...mergedProps()} />;
}

function ItemGroup(props: MenuItemGroupProps) {
	const api = useMenuContext();
	// The group's id labels it; decided once, at mount.
	const givenId = untrack(() => props.id);
	const id = typeof givenId === "string" ? givenId : createUniqueId();
	const mergedProps = createMemo(() =>
		mergeProps(() => api().getItemGroupProps({ id }), omit(props, "children")),
	);

	return (
		<MenuItemGroupProvider value={id}>
			<poly.div {...mergedProps()}>{props.children}</poly.div>
		</MenuItemGroupProvider>
	);
}

function ItemGroupLabel(props: MenuItemGroupLabelProps) {
	const api = useMenuContext();
	const groupId = useMenuItemGroupContext();
	const mergedProps = createMemo(() =>
		mergeProps(
			() => api().getItemGroupLabelProps({ htmlFor: groupId }),
			omit(props, "children"),
		),
	);

	return <poly.div {...mergedProps()}>{props.children}</poly.div>;
}

const OPTION_ITEM_KEYS = [
	"checked",
	"closeOnSelect",
	"disabled",
	"onCheckedChange",
	"value",
	"valueText",
] as const;

function OptionItem(props: {
	option: Accessor<menu.OptionItemProps>;
	elementProps: HTMLProps<"div"> & PolymorphicProps<"div">;
}) {
	const api = useMenuContext();
	const mergedProps = createMemo(() =>
		mergeProps(
			() => api().getOptionItemProps(props.option()),
			omit(props.elementProps, "children"),
		),
	);

	return (
		<MenuOptionItemProvider value={props.option}>
			<poly.div {...mergedProps()}>{props.elementProps.children}</poly.div>
		</MenuOptionItemProvider>
	);
}

function CheckboxItem(props: MenuCheckboxItemProps) {
	const [optionProps, localProps] = createSplitProps<
		Omit<menu.OptionItemProps, "type">
	>()(props, [...OPTION_ITEM_KEYS]);
	const option = createMemo((): menu.OptionItemProps => ({
		...optionProps,
		type: "checkbox",
	}));

	return <OptionItem option={option} elementProps={localProps} />;
}

function RadioItemGroup(props: MenuRadioItemGroupProps) {
	const [groupProps, localProps] = createSplitProps<{
		value?: string;
		onValueChange?: (details: { value: string }) => void;
	}>()(props, ["value", "onValueChange"]);

	return (
		<MenuRadioGroupProvider value={groupProps}>
			<ItemGroup {...localProps} />
		</MenuRadioGroupProvider>
	);
}

function RadioItem(props: MenuRadioItemProps) {
	const group = useMenuRadioGroupContext();
	const [optionProps, localProps] = createSplitProps<
		Omit<menu.OptionItemProps, "type" | "checked" | "onCheckedChange">
	>()(props, ["closeOnSelect", "disabled", "value", "valueText"]);
	const option = createMemo((): menu.OptionItemProps => ({
		...optionProps,
		type: "radio",
		checked: group.value === optionProps.value,
		onCheckedChange: () => group.onValueChange?.({ value: optionProps.value }),
	}));

	return <OptionItem option={option} elementProps={localProps} />;
}

function ItemIndicator(props: MenuItemIndicatorProps) {
	const api = useMenuContext();
	const option = useMenuOptionItemContext();
	const mergedProps = createMemo(() =>
		mergeProps(
			() => api().getItemIndicatorProps(option()),
			omit(props, "children"),
		),
	);

	return <poly.div {...mergedProps()}>{props.children}</poly.div>;
}

function ItemText(props: MenuItemTextProps) {
	const api = useMenuContext();
	const option = useMenuOptionItemContext();
	const mergedProps = createMemo(() =>
		mergeProps(() => api().getItemTextProps(option()), omit(props, "children")),
	);

	return <poly.div {...mergedProps()}>{props.children}</poly.div>;
}

const [MenuItemGroupProvider, useMenuItemGroupContext] = createContext<string>({
	hookName: "useMenuItemGroupContext",
	providerName: "<MenuItemGroupProvider />",
});

const [MenuRadioGroupProvider, useMenuRadioGroupContext] = createContext<{
	value?: string;
	onValueChange?: (details: { value: string }) => void;
}>({
	hookName: "useMenuRadioGroupContext",
	providerName: "<MenuRadioGroupProvider />",
});

const [MenuOptionItemProvider, useMenuOptionItemContext] = createContext<
	Accessor<menu.ItemBaseProps>
>({
	hookName: "useMenuOptionItemContext",
	providerName: "<MenuOptionItemProvider />",
});

const [MenuProvider, useMenuContext] = createContext<UseMenuReturn["api"]>({
	hookName: "useMenuContext",
	providerName: "<MenuProvider />",
	strict: false,
});

const [MenuMachineProvider, useMenuMachineContext] = createContext<
	UseMenuReturn["service"] | undefined
>({
	hookName: "useMenuMachineContext",
	providerName: "<MenuMachineProvider />",
	strict: false,
});

const [MenuTriggerItemProvider, useMenuTriggerItemContext] = createContext<
	Accessor<ReturnType<menu.Api["getTriggerItemProps"]> | undefined>
>({
	hookName: "useMenuTriggerItemContext",
	providerName: "<MenuTriggerItemProvider />",
	strict: false,
});
