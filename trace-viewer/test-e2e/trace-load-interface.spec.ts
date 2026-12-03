import { Buffer } from "node:buffer";
import { expect, test } from "./fixtures";
import {
	TRACE_API_URL,
	TraceViewerPage,
} from "./page-objects/trace-viewer-page";
import { generateTraceId, TraceDataBuilder } from "./test-data-builder";

const TEST_NAME = "playwright.dev browser page navigation trace";

test("shows a useful error for non-ZIP local files", async ({ page }) => {
	await page.goto("/");

	await page.locator('input[type="file"]').setInputFiles({
		name: "trace.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("not a trace zip"),
	});

	await expect(
		page.getByText("Select a Playwright OpenTelemetry trace ZIP file.", {
			exact: true,
		}),
	).toHaveCount(1);
	await expect(
		page.getByText("Load a Playwright OpenTelemetry trace"),
	).toBeVisible();
});

test("loads a trace ZIP dropped on the drop zone, refusing other files", async ({
	page,
	request,
}) => {
	const viewer = new TraceViewerPage(page);
	await viewer.goto();
	const dropZone = page
		.getByText("Drop trace ZIP file here")
		.locator("xpath=../..");

	const drop = async (file: { name: string; type: string; data: number[] }) => {
		const dataTransfer = await page.evaluateHandle((file) => {
			const transfer = new DataTransfer();
			transfer.items.add(
				new File([new Uint8Array(file.data)], file.name, { type: file.type }),
			);
			return transfer;
		}, file);
		await dropZone.dispatchEvent("dragenter", { dataTransfer });
		await dropZone.dispatchEvent("dragover", { dataTransfer });
		await dropZone.dispatchEvent("drop", { dataTransfer });
	};

	await test.step("A file that isn't a ZIP is refused", async () => {
		await drop({
			name: "trace.txt",
			type: "text/plain",
			data: [...Buffer.from("not a trace zip")],
		});
		await expect(
			page.getByText("Select a Playwright OpenTelemetry trace ZIP file.", {
				exact: true,
			}),
		).toBeVisible();
		await expect(dropZone).toHaveAttribute("data-invalid");
		await expect(dropZone).not.toHaveAttribute("data-dragging");
	});

	await test.step("A trace ZIP loads", async () => {
		const zip = await request.get(
			`${TRACE_API_URL}/fixtures/browser-page-spans-trace.zip`,
		);
		await drop({
			name: "trace.zip",
			type: "application/zip",
			data: [...(await zip.body())],
		});
		await expect(viewer.header.testName).toHaveText(TEST_NAME);
	});
});

test("the Select file button opens the file chooser", async ({ page }) => {
	await page.goto("/");

	const chooser = page.waitForEvent("filechooser");
	await page.getByRole("button", { name: "Select file" }).click();
	expect((await chooser).isMultiple()).toBe(false);
});

test("loads a remote trace ZIP URL from the URL field", async ({ page }) => {
	const viewer = new TraceViewerPage(page);
	await viewer.goto();

	await viewer.loadTraceFromUrl(
		`${TRACE_API_URL}/fixtures/browser-page-spans-trace.zip`,
	);

	await expect(viewer.header.testName).toHaveText(TEST_NAME);
	await expect(viewer.browserSpans.spanByName("/docs/intro")).toBeVisible();
});

test("shows source-specific information when API loading fails", async ({
	page,
}) => {
	const viewer = new TraceViewerPage(page);
	await viewer.goto();

	await viewer.loadTraceFromUrl(
		`${TRACE_API_URL}/playwright-otel-trace-viewer/v1/missing-trace`,
	);

	await expect(page.getByText("Failed to load trace")).toBeVisible();
	await expect(page.getByText(/Failed to fetch trace data/)).toBeVisible();
	await expect(page.getByPlaceholder("Enter API URL...")).toHaveValue(
		`${TRACE_API_URL}/playwright-otel-trace-viewer/v1/missing-trace`,
	);
	await expect(page.getByText("Drop trace ZIP file here")).toBeVisible();
	await expect(
		page.getByText(
			`${TRACE_API_URL}/playwright-otel-trace-viewer/v1/missing-trace/traces`,
		),
	).toBeVisible();
});

test("the URL field is labelled and says what is wrong with it", async ({
	page,
}) => {
	await page.goto("/");
	const field = page.getByRole("textbox", { name: "Trace API or ZIP URL" });
	await expect(field).toHaveAccessibleDescription(
		"Enter a trace API URL, or a URL ending in .zip.",
	);

	await field.press("Enter");
	await expect(field).toHaveAttribute("aria-invalid", "true");
	await expect(field).toHaveAccessibleDescription(
		"Enter a trace API URL, or a URL ending in .zip. Enter a trace API URL or trace ZIP URL.",
	);

	await field.fill("h");
	await expect(field).not.toHaveAttribute("aria-invalid");
});

test("lets a typo in the API URL be corrected after a 404", async ({
	page,
	request,
}) => {
	const viewer = new TraceViewerPage(page);
	const traceId = generateTraceId("aa11bb22cc33dd44ee55ff66");
	const typoTraceId = `${traceId.slice(0, -1)}${traceId.endsWith("9") ? "8" : "9"}`;
	const traceName = "Trace URL typo can be corrected";

	await new TraceDataBuilder(traceId, Date.now())
		.addTestSpan(traceName)
		.addStepSpan("Corrected typo")
		.send(request);

	await viewer.goto();
	await viewer.loadTraceFromUrl(
		`${TRACE_API_URL}/playwright-otel-trace-viewer/v1/${typoTraceId}`,
	);

	await expect(page.getByText("Failed to load trace")).toBeVisible();
	await expect(page.getByPlaceholder("Enter API URL...")).toHaveValue(
		`${TRACE_API_URL}/playwright-otel-trace-viewer/v1/${typoTraceId}`,
	);

	await viewer.loadTraceFromUrl(
		`${TRACE_API_URL}/playwright-otel-trace-viewer/v1/${traceId}`,
	);

	await expect(viewer.header.testName).toHaveText(traceName);
});

test.describe("when the trace API refuses access", () => {
	test.use({ locale: "en-GB", timezoneId: "UTC" });

	function refusedTraceUrl(code: string): string {
		const traceSource = `${TRACE_API_URL}/fixtures/refused-trace/${code}`;
		return `/?${new URLSearchParams({ traceSource, traceToken: "token" })}`;
	}

	test("an expired link says when it expired, and another trace can still be loaded", async ({
		page,
	}) => {
		await page.goto(refusedTraceUrl("token_expired"));

		await expect(
			page.getByRole("heading", { name: "This trace link has expired" }),
		).toBeVisible();
		await expect(page.getByText("6 Nov 2026, 11:53 UTC")).toBeVisible();
		await expect(page.getByPlaceholder("Enter API URL...")).toHaveCount(0);

		await page.getByRole("button", { name: "Load a different trace" }).click();

		await expect(page.getByPlaceholder("Enter API URL...")).toHaveValue("");
		await expect(page).not.toHaveURL(/traceToken/);
	});

	test("a reason the viewer doesn't know falls back to the load form", async ({
		page,
	}) => {
		await page.goto(refusedTraceUrl("token_stolen"));

		await expect(page.getByText("Failed to load trace")).toBeVisible();
		await expect(page.getByPlaceholder("Enter API URL...")).toBeVisible();
	});
});
