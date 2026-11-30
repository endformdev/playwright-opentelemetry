import { Field } from "@ark-ui/solid/field";
import {
	FileUpload,
	type FileUploadFileAcceptDetails,
	type FileUploadFileError,
	type FileUploadFileRejectDetails,
} from "@ark-ui/solid/file-upload";
import { createEffect, createSignal, Show } from "solid-js";
import {
	parseTraceSourceInput,
	readTraceTokenQueryParam,
	type TraceSource,
} from "./trace-source";

const ZIP_ACCEPT = ".zip,application/zip,application/x-zip-compressed";

const fileErrorMessages: Record<FileUploadFileError, string> = {
	TOO_MANY_FILES: "Select one trace ZIP file at a time.",
	FILE_INVALID_TYPE: "Select a Playwright OpenTelemetry trace ZIP file.",
	FILE_TOO_LARGE: "The trace ZIP file is too large.",
	FILE_TOO_SMALL: "The trace ZIP file is empty.",
	FILE_INVALID: "Select a valid trace ZIP file.",
	FILE_EXISTS: "That trace ZIP file is already selected.",
};

function isZipFile(file: File): boolean {
	return (
		file.name.toLowerCase().endsWith(".zip") ||
		file.type === "application/zip" ||
		file.type === "application/x-zip-compressed"
	);
}

function fileErrorText(error: FileUploadFileError): string {
	return fileErrorMessages[error] ?? String(error);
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
	const [apiUrl, setApiUrl] = createSignal(props.initialApiUrl ?? "");
	const [fileError, setFileError] = createSignal("");
	const [apiError, setApiError] = createSignal("");

	createEffect(() => {
		const initialApiUrl = props.initialApiUrl;
		if (initialApiUrl !== undefined) setApiUrl(initialApiUrl);
	});

	const handleFileAccept = (details: FileUploadFileAcceptDetails) => {
		const file = details.files[0];
		if (!file) return;

		setFileError("");
		setApiError("");
		props.onLoadSource({ kind: "local-zip", file });
	};

	const handleFileReject = (details: FileUploadFileRejectDetails) => {
		const firstError = details.files[0]?.errors[0];
		setFileError(
			firstError ? fileErrorText(firstError) : "Select a trace ZIP file.",
		);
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
		setFileError("");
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
							class="h-9 min-w-0 flex-1 px-3 text-sm border border-hairline-strong rounded-md focus:ring-4 focus:ring-focus/10 focus:outline-1 focus:-outline-offset-1 focus:outline-focus/50 text-ink placeholder:text-ink-muted data-[invalid]:border-fill-danger"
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

				<Field.Root invalid={Boolean(fileError())}>
					<FileUpload.Root
						accept={ZIP_ACCEPT}
						maxFiles={1}
						invalid={Boolean(fileError())}
						onFileAccept={handleFileAccept}
						onFileReject={handleFileReject}
						validate={(file) =>
							isZipFile(file) ? null : ["FILE_INVALID_TYPE"]
						}
					>
						<FileUpload.Label class="sr-only">Trace ZIP file</FileUpload.Label>
						<FileUpload.Dropzone
							disableClick
							class="rounded-xl border border-dashed border-hairline-strong bg-surface-subtle px-6 py-8 text-ink-secondary transition-colors data-[dragging]:border-fill-info-subtle data-[dragging]:bg-surface-info data-[invalid]:border-fill-danger data-[invalid]:bg-surface-danger"
						>
							<div class="space-y-3">
								<div class="font-medium text-ink">Drop trace ZIP file here</div>
								<div class="text-sm text-ink-muted">or</div>
								<FileUpload.Trigger class="inline-flex h-9 items-center px-4 bg-fill-primary hover:bg-fill-primary/90 rounded-md shadow-sm text-sm font-medium cursor-pointer transition-colors text-ink-inverse">
									Select file
								</FileUpload.Trigger>
							</div>
						</FileUpload.Dropzone>
						<FileUpload.HiddenInput />
					</FileUpload.Root>
					<Field.HelperText class="mt-2 block text-sm text-ink-muted">
						Upload a local Playwright OpenTelemetry trace ZIP.
					</Field.HelperText>
					<Field.ErrorText class="mt-2 block text-sm text-ink-danger">
						{fileError()}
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
