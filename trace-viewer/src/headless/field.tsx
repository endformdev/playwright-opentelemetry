import { ariaAttr, dataAttr } from "@zag-js/dom-query";
import { mergeProps } from "@zag-js/solid";
import {
	Show,
	createMemo,
	createSignal,
	createUniqueId,
	merge,
	omit,
	onSettled,
	untrack,
} from "solid-js";
import { composeRefs } from "./compose-refs";
import { createContext } from "./create-context";
import { createSplitProps } from "./create-split-props";
import { type HTMLProps, poly, type PolymorphicProps } from "./factory";
import type { MaybeAccessor } from "./factory";

export interface FieldElementIds {
	root?: string;
	control?: string;
	label?: string;
	errorText?: string;
	helperText?: string;
}

export interface UseFieldProps {
	id?: string;
	ids?: FieldElementIds;
	required?: boolean;
	disabled?: boolean;
	invalid?: boolean;
	readOnly?: boolean;
	target?: string;
}

export type UseFieldReturn = ReturnType<typeof useField>;

export interface FieldRootProps
	extends
		UseFieldProps,
		Omit<HTMLProps<"div">, keyof UseFieldProps>,
		PolymorphicProps<"div"> {}

export interface FieldLabelProps
	extends HTMLProps<"label">, PolymorphicProps<"label"> {}

export interface FieldHelperTextProps
	extends HTMLProps<"span">, PolymorphicProps<"span"> {}

export interface FieldErrorTextProps
	extends HTMLProps<"span">, PolymorphicProps<"span"> {}

export interface FieldInputProps
	extends HTMLProps<"input">, PolymorphicProps<"input"> {}

export const Field = {
	Root,
	Label,
	Input,
	HelperText,
	ErrorText,
};

export function useField(props?: MaybeAccessor<UseFieldProps>) {
	const fieldProps = merge(
		{ disabled: false, required: false, invalid: false, readOnly: false },
		props,
	);
	const [hasHelperText, setHasHelperText] = createSignal(false);
	// Field wiring is decided once, at mount.
	const ids = untrack(() => ({
		id: fieldProps.id,
		root: fieldProps.ids?.root,
		control: fieldProps.ids?.control,
		errorText: fieldProps.ids?.errorText,
		helperText: fieldProps.ids?.helperText,
		label: fieldProps.ids?.label,
	}));
	const id = ids.id ?? createUniqueId();
	const [rootRef, setRootRef] = createSignal<HTMLDivElement | undefined>(
		undefined,
	);
	const rootId = ids.root ?? `field::${id}`;
	const errorTextId = ids.errorText ?? `field::${id}::error-text`;
	const helperTextId = ids.helperText ?? `field::${id}::helper-text`;
	const labelId = ids.label ?? `field::${id}::label`;

	onSettled(() => {
		const rootNode = rootRef();
		if (!rootNode) {
			return;
		}
		const checkTextElements = () => {
			setHasHelperText(document.getElementById(helperTextId) !== null);
		};
		checkTextElements();
		const observer = new MutationObserver(checkTextElements);
		observer.observe(rootNode, { childList: true, subtree: true });
		return () => observer.disconnect();
	});

	const getRootProps = () => ({
		"data-scope": "field",
		"data-part": "root",
		id: rootId,
		role: "group" as const,
		"data-disabled": dataAttr(fieldProps.disabled),
		"data-invalid": dataAttr(fieldProps.invalid),
		"data-readonly": dataAttr(fieldProps.readOnly),
	});

	const targetControlId = () => {
		if (fieldProps.target) {
			return `field::${id}::item::${fieldProps.target}`;
		}
		return id;
	};

	const getLabelProps = () => ({
		"data-scope": "field",
		"data-part": "label",
		id: labelId,
		"data-disabled": dataAttr(fieldProps.disabled),
		"data-invalid": dataAttr(fieldProps.invalid),
		"data-readonly": dataAttr(fieldProps.readOnly),
		"data-required": dataAttr(fieldProps.required),
		for: targetControlId(),
	});

	const ariaDescribedby = () => {
		if (hasHelperText()) {
			return helperTextId;
		}
		return undefined;
	};

	const getInputProps = () => ({
		"data-scope": "field",
		"data-part": "input",
		id,
		"aria-describedby":
			[ariaDescribedby(), fieldProps.invalid ? errorTextId : undefined]
				.filter(Boolean)
				.join(" ") || undefined,
		"aria-invalid": ariaAttr(fieldProps.invalid),
		"data-invalid": dataAttr(fieldProps.invalid),
		"aria-required": ariaAttr(fieldProps.required),
		required: fieldProps.required,
		disabled: fieldProps.disabled,
		readOnly: fieldProps.readOnly,
	});

	const getHelperTextProps = () => ({
		id: helperTextId,
		"data-scope": "field",
		"data-part": "helper-text",
		"data-disabled": dataAttr(fieldProps.disabled),
	});

	const getErrorTextProps = () => ({
		id: errorTextId,
		"data-scope": "field",
		"data-part": "error-text",
		"aria-live": "polite",
	});

	return createMemo(() => ({
		ariaDescribedby: ariaDescribedby(),
		ids: {
			control: id,
			label: labelId,
			errorText: errorTextId,
			helperText: helperTextId,
		},
		refs: {
			rootRef: setRootRef,
		},
		disabled: fieldProps.disabled,
		invalid: fieldProps.invalid,
		readOnly: fieldProps.readOnly,
		required: fieldProps.required,
		getLabelProps,
		getRootProps,
		getInputProps,
		getHelperTextProps,
		getErrorTextProps,
	}));
}

function Root(props: FieldRootProps) {
	const [useFieldProps, localProps] = createSplitProps<UseFieldProps>()(props, [
		"id",
		"ids",
		"disabled",
		"invalid",
		"readOnly",
		"required",
		"target",
	]);
	const field = useField(useFieldProps);
	const mergedProps = createMemo(() =>
		mergeProps(() => field().getRootProps(), omit(localProps, "children")),
	);
	// A reactive read in the ref recreates the root element whenever the field
	// state changes, so read the stable setter once.
	const rootRef = untrack(() => field().refs.rootRef);

	return (
		<FieldProvider value={field}>
			<poly.div {...mergedProps()} ref={composeRefs(rootRef, props.ref)}>
				{localProps.children}
			</poly.div>
		</FieldProvider>
	);
}

function Label(props: FieldLabelProps) {
	const field = useFieldContext();
	const mergedProps = createMemo(() =>
		mergeProps(() => field?.().getLabelProps(), omit(props, "children")),
	);

	return <poly.label {...mergedProps()}>{props.children}</poly.label>;
}

function Input(props: FieldInputProps) {
	const field = useFieldContext();
	const mergedProps = createMemo(() =>
		mergeProps(() => field?.().getInputProps(), props),
	);

	return <poly.input {...mergedProps()} />;
}

function HelperText(props: FieldHelperTextProps) {
	const field = useFieldContext();
	const mergedProps = createMemo(() =>
		mergeProps(() => field?.().getHelperTextProps(), omit(props, "children")),
	);

	return <poly.span {...mergedProps()}>{props.children}</poly.span>;
}

function ErrorText(props: FieldErrorTextProps) {
	const field = useFieldContext();
	const mergedProps = createMemo(() =>
		mergeProps(() => field?.().getErrorTextProps(), omit(props, "children")),
	);

	return (
		<Show when={field?.().invalid}>
			<poly.span {...mergedProps()}>{props.children}</poly.span>
		</Show>
	);
}

const [FieldProvider, useFieldContext] = createContext<UseFieldReturn>({
	hookName: "useFieldContext",
	providerName: "<FieldProvider />",
	strict: false,
});

export { useFieldContext };
