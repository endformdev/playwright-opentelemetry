import type { JSX } from "solid-js";

export function LoadingOverlay(): JSX.Element {
	return (
		<div class="absolute inset-0 bg-surface/80 flex items-center justify-center z-50">
			<div class="text-center">
				<div class="text-ink-secondary mb-2">Loading trace data...</div>
				<div class="mx-auto mt-3 h-6 w-6 rounded-full border-2 border-hairline-strong border-t-fill-playhead animate-spin" />
			</div>
		</div>
	);
}
