import { type ComponentProps, Portal as SolidPortal } from "@solidjs/web";
import { Show } from "solid-js";
import { usePresenceContext } from "./presence";

export function Portal(props: ComponentProps<typeof SolidPortal>) {
	const presence = usePresenceContext();

	return (
		<Show when={!presence().unmounted}>
			<SolidPortal {...props} />
		</Show>
	);
}
