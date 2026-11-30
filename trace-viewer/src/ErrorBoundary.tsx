import {
	type Component,
	type JSX,
	ErrorBoundary as SolidErrorBoundary,
} from "solid-js";

export interface ErrorFallbackProps {
	error: Error;
	reset: () => void;
}

const DefaultErrorFallback: Component<ErrorFallbackProps> = (props) => {
	return (
		<div class="min-h-screen bg-surface text-ink flex items-center justify-center p-8">
			<div class="max-w-lg w-full bg-surface-subtle rounded-lg border border-hairline-danger p-6 space-y-4">
				<div class="flex items-center gap-3">
					<div class="w-10 h-10 rounded-full bg-surface-danger-strong flex items-center justify-center">
						<svg
							class="w-6 h-6 text-fill-danger"
							fill="none"
							viewBox="0 0 24 24"
							stroke="currentColor"
							aria-hidden="true"
						>
							<path
								stroke-linecap="round"
								stroke-linejoin="round"
								stroke-width="2"
								d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
							/>
						</svg>
					</div>
					<h2 class="text-xl font-semibold text-ink-danger">
						Something went wrong
					</h2>
				</div>

				<div class="bg-surface-strong rounded p-4">
					<p class="text-sm text-ink-secondary font-mono break-all">
						{props.error.message}
					</p>
				</div>

				{props.error.stack && (
					<details class="text-xs">
						<summary class="text-ink-muted cursor-pointer hover:text-ink-secondary">
							Stack trace
						</summary>
						<pre class="mt-2 bg-surface-strong rounded p-3 text-ink-secondary overflow-auto max-h-48 font-mono">
							{props.error.stack}
						</pre>
					</details>
				)}

				<div class="flex gap-3 pt-2">
					<button
						type="button"
						onClick={props.reset}
						class="px-4 py-2 border border-hairline bg-surface hover:bg-surface-strong rounded-md shadow-xs text-sm font-medium transition-colors"
					>
						Try again
					</button>
					<button
						type="button"
						onClick={() => window.location.reload()}
						class="px-4 py-2 border border-hairline bg-surface hover:bg-surface-strong rounded-md shadow-xs text-sm font-medium transition-colors"
					>
						Reload page
					</button>
				</div>
			</div>
		</div>
	);
};

export interface ErrorBoundaryProps {
	fallback?: Component<ErrorFallbackProps>;
	children: JSX.Element;
}

export const ErrorBoundary: Component<ErrorBoundaryProps> = (props) => {
	const FallbackComponent = props.fallback ?? DefaultErrorFallback;

	return (
		<SolidErrorBoundary
			fallback={(error, reset) => (
				<FallbackComponent error={error} reset={reset} />
			)}
		>
			{props.children}
		</SolidErrorBoundary>
	);
};
