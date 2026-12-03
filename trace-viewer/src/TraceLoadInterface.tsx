import { createSignal, Show } from "solid-js";
import { Field } from "./headless/field";
import {
	parseTraceSourceInput,
	readTraceTokenQueryParam,
	type TraceSource,
} from "./trace-source";

const ZIP_ACCEPT = ".zip,application/zip,application/x-zip-compressed";

function isZipFile(file: File): boolean {
	return (
		file.name.toLowerCase().endsWith(".zip") ||
		file.type === "application/zip" ||
		file.type === "application/x-zip-compressed"
	);
}

/** Why the files can't be loaded, or null for one trace ZIP */
function fileError(files: File[]): string | null {
	if (files.length === 0) return "Select a trace ZIP file.";
	if (files.length > 1) return "Select one trace ZIP file at a time.";
	const [file] = files;
	if (!file || !isZipFile(file)) {
		return "Select a Playwright OpenTelemetry trace ZIP file.";
	}
	if (file.size === 0) return "The trace ZIP file is empty.";
	return null;
}

export interface TraceLoadInterfaceProps {
	onLoadSource: (source: TraceSource) => void;
	initialApiUrl?: string;
	status: TraceLoadInterfaceStatus;
}

export type TraceLoadInterfaceStatus =
	| { kind: "idle" }
	| { kind: "loading"; message: string }
	| { kind: "error"; message: string };

export function TraceLoadInterface(props: TraceLoadInterfaceProps) {
	// Follows the URL of the trace on show, keeping what was typed since
	const [apiUrl, setApiUrl] = createSignal(
		(prev?: string) => props.initialApiUrl ?? prev ?? "",
	);
	const [fileErrorText, setFileErrorText] = createSignal("");
	const [apiError, setApiError] = createSignal("");
	const [dragging, setDragging] = createSignal(false);
	let fileInput: HTMLInputElement | undefined;

	const handleFiles = (files: File[]) => {
		const error = fileError(files);
		if (error) {
			setFileErrorText(error);
			return;
		}
		const [file] = files;
		if (!file) return;

		setFileErrorText("");
		setApiError("");
		props.onLoadSource({ kind: "local-zip", file });
	};

	const handleDragOver = (event: DragEvent) => {
		if (!event.dataTransfer?.types.includes("Files")) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
		setDragging(true);
	};

	const handleDragLeave = (event: DragEvent) => {
		const related = event.relatedTarget;
		if (related instanceof Node && event.currentTarget instanceof Node) {
			if (event.currentTarget.contains(related)) return;
		}
		setDragging(false);
	};

	const handleDrop = (event: DragEvent) => {
		event.preventDefault();
		setDragging(false);
		handleFiles([...(event.dataTransfer?.files ?? [])]);
	};

	const handleApiLoad = () => {
		const url = apiUrl().trim();
		if (!url) {
			setApiError("Enter a trace API URL or trace ZIP URL.");
			return;
		}

		const source = parseTraceSourceInput(url, readTraceTokenQueryParam());
		if (!source) {
			setApiError("Enter a trace API URL or trace ZIP URL.");
			return;
		}

		setApiError("");
		setFileErrorText("");
		props.onLoadSource(source);
	};

	const handleApiKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Enter") {
			handleApiLoad();
		}
	};

	return (
		<div class="flex-1 flex items-center justify-center px-4">
			<div class="w-full max-w-2xl text-center space-y-6">
				<div class="text-xl font-medium tracking-[-0.03em] text-ink">
					Load a Playwright OpenTelemetry trace
				</div>

				<Show when={props.status.kind === "loading"}>
					<div class="mx-auto max-w-xl rounded-md border border-hairline-info bg-surface-info px-3 py-2 text-sm text-ink-info-strong">
						<div class="font-medium">Loading trace</div>
						<div class="mt-1">{loadingMessage(props.status)}</div>
					</div>
				</Show>

				<Show when={props.status.kind === "error"}>
					<div class="mx-auto max-w-xl rounded-md border border-hairline-danger bg-surface-danger px-3 py-2 text-sm text-ink-danger-strong">
						<div class="font-medium">Failed to load trace</div>
						<div class="mt-1 break-words">{errorMessage(props.status)}</div>
					</div>
				</Show>

				<Field.Root invalid={Boolean(apiError())}>
					<Field.Label class="sr-only">Trace API or ZIP URL</Field.Label>
					<div class="flex items-start gap-2 justify-center">
						<Field.Input
							type="text"
							placeholder="Enter API URL..."
							class="h-9 min-w-0 flex-1 px-3 text-sm border border-hairline-strong rounded-md focus:ring-4 focus:ring-focus/10 focus:outline-1 focus:-outline-offset-1 focus:outline-focus/50 text-ink placeholder:text-ink-muted data-invalid:border-fill-danger"
							value={apiUrl()}
							onInput={(event) => {
								setApiUrl(event.currentTarget.value);
								if (apiError()) setApiError("");
							}}
							onKeyDown={handleApiKeyDown}
						/>
						<button
							type="button"
							class="h-9 px-4 bg-fill-primary hover:bg-fill-primary/90 rounded-md shadow-sm text-sm font-medium transition-colors text-ink-inverse disabled:opacity-50 disabled:cursor-not-allowed"
							onClick={handleApiLoad}
							disabled={!apiUrl().trim() || props.status.kind === "loading"}
						>
							Load
						</button>
					</div>
					<Field.HelperText class="mt-2 block text-sm text-ink-muted">
						Enter a trace API URL, or a URL ending in .zip.
					</Field.HelperText>
					<Show when={apiError()}>
						<Field.ErrorText class="mt-2 block text-sm text-ink-danger">
							{apiError()}
						</Field.ErrorText>
					</Show>
				</Field.Root>

				<div class="text-ink-muted">or</div>

				<Field.Root invalid={Boolean(fileErrorText())}>
					<div
						class="rounded-xl border border-dashed border-hairline-strong bg-surface-subtle px-6 py-8 text-ink-secondary transition-colors data-dragging:border-fill-info-subtle data-dragging:bg-surface-info data-invalid:border-fill-danger data-invalid:bg-surface-danger"
						data-dragging={dragging()}
						data-invalid={Boolean(fileErrorText())}
						onDragEnter={handleDragOver}
						onDragOver={handleDragOver}
						onDragLeave={handleDragLeave}
						onDrop={handleDrop}
					>
						<div class="space-y-3">
							<div class="font-medium text-ink">Drop trace ZIP file here</div>
							<div class="text-sm text-ink-muted">or</div>
							<button
								type="button"
								class="inline-flex h-9 items-center px-4 bg-fill-primary hover:bg-fill-primary/90 rounded-md shadow-sm text-sm font-medium cursor-pointer transition-colors text-ink-inverse"
								onClick={() => fileInput?.click()}
							>
								Select file
							</button>
						</div>
					</div>
					<input
						ref={fileInput}
						type="file"
						accept={ZIP_ACCEPT}
						class="sr-only"
						tabindex="-1"
						aria-label="Trace ZIP file"
						onChange={(event) => {
							const input = event.currentTarget;
							handleFiles([...(input.files ?? [])]);
							// Choosing the same file again loads it again
							input.value = "";
						}}
					/>
					<Field.HelperText class="mt-2 block text-sm text-ink-muted">
						Upload a local Playwright OpenTelemetry trace ZIP.
					</Field.HelperText>
					<Field.ErrorText class="mt-2 block text-sm text-ink-danger">
						{fileErrorText()}
					</Field.ErrorText>
				</Field.Root>
			</div>
		</div>
	);
}

function loadingMessage(status: TraceLoadInterfaceStatus): string {
	return status.kind === "loading" ? status.message : "";
}

function errorMessage(status: TraceLoadInterfaceStatus): string {
	return status.kind === "error" ? status.message : "";
}
