import { expect, type Page, test } from "./fixtures";
import { TraceViewerPage } from "./page-objects/trace-viewer-page";
import {
	generateTraceId,
	SpanKind,
	TraceDataBuilder,
} from "./test-data-builder";

// Bar geometry is asserted after each move; animated moves are covered by
// their own test below.
test.use({ reducedMotion: "reduce" });

interface FocusedBar {
	name: string;
	region: string;
	row: number;
	/** Bar width as a fraction of the timeline plot */
	widthFraction: number;
	/** Whether the whole bar lies inside the timeline plot */
	inPlot: boolean;
	/** Whether the whole bar lies inside its panel's scroll area */
	inScrollArea: boolean;
}

async function focusedBar(page: Page): Promise<FocusedBar | null> {
	return page.evaluate(() => {
		const bars = document.querySelectorAll<HTMLElement>(
			'[role="listitem"][data-span-focused="true"]',
		);
		if (bars.length !== 1) return null;
		const bar = bars[0];
		const plot = document
			.querySelector("[data-timeline-plot]")!
			.getBoundingClientRect();
		const scroller = bar.closest('[role="list"]')!.getBoundingClientRect();
		const box = bar.getBoundingClientRect();
		return {
			name: bar.dataset.spanName!,
			region: bar
				.closest(
					'[role="region"][aria-label]:not([aria-label="Trace timeline"])',
				)!
				.getAttribute("aria-label")!,
			row: Number(bar.dataset.spanRow),
			widthFraction: box.width / plot.width,
			inPlot: box.left >= plot.left - 1 && box.right <= plot.right + 1,
			inScrollArea:
				box.top >= scroller.top - 1 && box.bottom <= scroller.bottom + 1,
		};
	});
}

/** Waits for one focused bar, fully visible in the plot and its panel. */
async function expectFocused(
	page: Page,
	expected: { name: string; region?: string },
): Promise<FocusedBar> {
	await expect
		.poll(async () => {
			const bar = await focusedBar(page);
			return (
				bar && {
					name: bar.name,
					region: bar.region,
					inPlot: bar.inPlot,
					inScrollArea: bar.inScrollArea,
				}
			);
		})
		.toEqual({
			name: expected.name,
			region: expected.region ?? "Steps Timeline",
			inPlot: true,
			inScrollArea: true,
		});
	return (await focusedBar(page))!;
}

async function expectNoHorizontalScroll(page: Page): Promise<void> {
	expect(
		await page.evaluate(() => ({
			scrollX: window.scrollX,
			overflow:
				document.scrollingElement!.scrollWidth -
				document.scrollingElement!.clientWidth,
		})),
	).toEqual({ scrollX: 0, overflow: 0 });
}

/**
 * The whole test's bar width as a share of the timeline plot: the zoom level,
 * 1 when the whole trace is in view.
 */
async function zoomLevel(page: Page): Promise<number> {
	return page.evaluate(() => {
		const plot = document
			.querySelector("[data-timeline-plot]")!
			.getBoundingClientRect();
		const root = document
			.querySelector('[data-span-name="Keyboard navigation"]')!
			.getBoundingClientRect();
		return root.width / plot.width;
	});
}

// Steps (10s test):
// row 0: test                                                   [0, 10000]
// row 1: Before Hooks [100,1600]  Open page [2000,4000]  Verify [5000,8000]  After Hooks [9000,9900]
// row 2: Fixture [200,1400]       Click [2990,3010]  Fill [3200,3800]   Assert [5500,7500]  Teardown [9480,9600]
// Browser: "Click request" [2995, 3055] under Click, "Assert request" [6300, 6700]
// Open page is centered on Click, so moving down from it lands on Click.
async function sendNavigationTrace(
	page: Page,
	request: Parameters<TraceDataBuilder["send"]>[0],
	prefix: string,
) {
	const builder = new TraceDataBuilder(
		generateTraceId(prefix),
		Date.now(),
	).addTestSpan("Keyboard navigation", 10000);
	const beforeHooks = builder.addStepSpanAndGetId("Before Hooks", 1500, {
		startOffsetMs: 100,
	});
	builder.addStepSpanAndGetId("Fixture", 1200, {
		startOffsetMs: 200,
		parentSpanId: beforeHooks,
	});
	const openPage = builder.addStepSpanAndGetId("Open page", 2000, {
		startOffsetMs: 2000,
	});
	const click = builder.addStepSpanAndGetId("Click", 20, {
		startOffsetMs: 2990,
		parentSpanId: openPage,
	});
	builder.addStepSpanAndGetId("Fill", 600, {
		startOffsetMs: 3200,
		parentSpanId: openPage,
	});
	const verify = builder.addStepSpanAndGetId("Verify", 3000, {
		startOffsetMs: 5000,
	});
	builder.addStepSpanAndGetId("Assert", 2000, {
		startOffsetMs: 5500,
		parentSpanId: verify,
	});
	const afterHooks = builder.addStepSpanAndGetId("After Hooks", 900, {
		startOffsetMs: 9000,
	});
	builder.addStepSpanAndGetId("Teardown", 120, {
		startOffsetMs: 9480,
		parentSpanId: afterHooks,
	});
	for (const [name, startOffsetMs, durationMs] of [
		["Click request", 2995, 60],
		["Assert request", 6300, 400],
	] as const) {
		builder.addCustomSpan({
			serviceName: "playwright-browser",
			scopeName: "playwright-browser",
			name,
			kind: SpanKind.CLIENT,
			startOffsetMs,
			durationMs,
		});
	}
	await builder.send(request);

	const viewer = new TraceViewerPage(page);
	await viewer.loadTraceFromApi(builder.getTraceId());
	await expect(viewer.header.testName).toHaveText("Keyboard navigation");
	await expect(viewer.steps.spanByName("Open page")).toBeVisible();
	// The player shows until the viewer finds the trace has no screenshots, and
	// while it shows, it takes the arrow keys.
	await expect(viewer.stepViewer.root).toBeHidden();
	return { viewer, ids: { beforeHooks, openPage, click, verify } };
}

test("arrow keys start at the root test step without scrolling the page", async ({
	page,
	request,
}) => {
	await sendNavigationTrace(page, request, "kbdnavstart");
	await expectNoHorizontalScroll(page);

	await page.keyboard.press("ArrowRight");
	await expectFocused(page, { name: "Keyboard navigation" });
	await expectNoHorizontalScroll(page);

	await page.keyboard.press("ArrowLeft");
	await expectFocused(page, { name: "Keyboard navigation" });
	await expectNoHorizontalScroll(page);
});

test("left and right hop along a row without zooming", async ({
	page,
	request,
}) => {
	const { viewer, ids } = await sendNavigationTrace(page, request, "kbdnavrow");

	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowDown");
	await expectFocused(page, { name: "Verify" });

	await page.keyboard.press("ArrowLeft");
	await expectFocused(page, { name: "Open page" });
	await page.keyboard.press("ArrowLeft");
	await expectFocused(page, { name: "Before Hooks" });
	expect(await zoomLevel(page)).toBeCloseTo(1, 2);

	// The focused step is visible in the timeline and the details panel.
	await expect(viewer.steps.spanById(ids.beforeHooks)).toHaveAttribute(
		"data-span-focused",
		"true",
	);
	await expect(viewer.details.spanDetailsById(ids.beforeHooks)).toHaveAttribute(
		"data-focused",
		"true",
	);

	for (const name of ["Open page", "Verify", "After Hooks"]) {
		await page.keyboard.press("ArrowRight");
		await expectFocused(page, { name });
		expect(await zoomLevel(page)).toBeCloseTo(1, 2);
	}
	await page.keyboard.press("ArrowRight");
	await expectFocused(page, { name: "After Hooks" });

	// Even a much smaller span on the next row keeps the zoom level.
	await page.keyboard.press("Escape");
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowLeft");
	await expectFocused(page, { name: "Open page" });
	await page.keyboard.press("ArrowDown");
	await expectFocused(page, { name: "Click" });
	expect(await zoomLevel(page)).toBeCloseTo(1, 2);
	await expect(viewer.details.spanDetailsById(ids.click)).toHaveAttribute(
		"data-focused",
		"true",
	);
	await expectNoHorizontalScroll(page);
});

test("zoomed in, arrows pan a span into view and keep the zoom", async ({
	page,
	request,
}) => {
	const { viewer } = await sendNavigationTrace(page, request, "kbdnavpan");
	const openPage = viewer.steps.spanByName("Open page");
	const plot = page.locator("[data-timeline-plot]");

	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowDown");
	await expectFocused(page, { name: "Verify" });
	// Two 2x steps around the line locked at 5000ms: 3750-6250ms in view.
	await viewer.wheelTimelineAtRatio(0.5, -200, { shift: true, repeat: 2 });
	await expect.poll(() => zoomLevel(page)).toBeGreaterThan(3.9);
	const zoomed = await zoomLevel(page);
	expect((await openPage.boundingBox())!.x).toBeLessThan(
		(await plot.boundingBox())!.x,
	);

	// Open page (2000-4000ms) fits in the window, so it pans fully into view.
	await page.keyboard.press("ArrowLeft");
	await expectFocused(page, { name: "Open page" });
	expect(await zoomLevel(page)).toBeCloseTo(zoomed, 3);

	// Click is already in view, so nothing moves.
	const before = await openPage.boundingBox();
	await page.keyboard.press("ArrowDown");
	await expectFocused(page, { name: "Click" });
	expect(await openPage.boundingBox()).toEqual(before);
	await expectNoHorizontalScroll(page);
});

test("down moves into what is beneath and up retraces the path", async ({
	page,
	request,
}) => {
	const { viewer } = await sendNavigationTrace(page, request, "kbdnavvert");
	const lockedTime = (ms: number) =>
		viewer.header.root.getByText(`${ms}ms`, { exact: true });

	// The root's center (5000ms) is where Verify starts.
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowDown");
	await expectFocused(page, { name: "Verify" });
	await expect(lockedTime(5000)).toBeVisible();

	// Nothing is under the line at 5000ms, but Assert is beneath Verify: the
	// line moves just far enough to land on it.
	await page.keyboard.press("ArrowDown");
	await expectFocused(page, { name: "Assert" });
	await expect(lockedTime(5500)).toBeVisible();

	// Down crosses into the browser panel the same way.
	await page.keyboard.press("ArrowDown");
	await expectFocused(page, {
		name: "Assert request",
		region: "Browser Spans",
	});
	await expect(lockedTime(6300)).toBeVisible();
	await page.keyboard.press("ArrowDown");
	await expectFocused(page, {
		name: "Assert request",
		region: "Browser Spans",
	});

	// Up retraces the same bars and times back to the root.
	for (const [name, ms] of [
		["Assert", 5500],
		["Verify", 5000],
		["Keyboard navigation", 5000],
	] as const) {
		await page.keyboard.press("ArrowUp");
		await expectFocused(page, { name });
		await expect(lockedTime(ms)).toBeVisible();
	}
	await page.keyboard.press("ArrowUp");
	await expectFocused(page, { name: "Keyboard navigation" });
});

test("down picks a child next to the line when the line falls in a gap", async ({
	page,
	request,
}) => {
	const { viewer } = await sendNavigationTrace(page, request, "kbdnavgap");

	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowRight");
	await expectFocused(page, { name: "After Hooks" });
	await expect(
		viewer.header.root.getByText("9450ms", { exact: true }),
	).toBeVisible();

	// After Hooks' center is just before Teardown starts.
	await page.keyboard.press("ArrowDown");
	await expectFocused(page, { name: "Teardown" });
	await expect(
		viewer.header.root.getByText("9480ms", { exact: true }),
	).toBeVisible();
});

test("clicking a span then using arrows continues from that span", async ({
	page,
	request,
}) => {
	const { viewer } = await sendNavigationTrace(page, request, "kbdnavclick");

	await viewer.steps.spanByName("Open page").click();
	await expectFocused(page, { name: "Open page" });

	await page.keyboard.press("ArrowRight");
	await expectFocused(page, { name: "Verify" });

	await page.keyboard.press("Escape");
	await expect(page.locator("[data-span-focused]")).toHaveCount(0);
});

test("the details panel parent button focuses the parent", async ({
	page,
	request,
}) => {
	const { viewer, ids } = await sendNavigationTrace(
		page,
		request,
		"kbdnavparent",
	);

	await page.keyboard.press("Escape");
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowLeft");
	await page.keyboard.press("ArrowDown");
	await expectFocused(page, { name: "Click" });

	await viewer.details.parentButtonForSpanId(ids.click, ids.openPage).click();
	await expectFocused(page, { name: "Open page" });
	expect(await zoomLevel(page)).toBeCloseTo(1, 2);
	await expect(viewer.details.spanDetailsById(ids.openPage)).toHaveAttribute(
		"data-focused",
		"true",
	);
});

test("after pressing inside the details panel, arrow keys leave timeline focus alone", async ({
	page,
	request,
}) => {
	const { viewer } = await sendNavigationTrace(page, request, "kbdnavdetails");

	await page.keyboard.press("ArrowRight");
	await expectFocused(page, { name: "Keyboard navigation" });

	await viewer.details.root.click({ position: { x: 20, y: 20 } });
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowDown");
	await expect
		.poll(async () => (await focusedBar(page))?.name)
		.toBe("Keyboard navigation");

	// Pressing anywhere else hands arrow keys back to the timeline.
	await viewer.header.testName.click();
	await page.keyboard.press("ArrowDown");
	await expectFocused(page, { name: "Verify" });
});

test("arrow keys typed into search do not move timeline focus", async ({
	page,
	request,
}) => {
	const { viewer } = await sendNavigationTrace(page, request, "kbdnavsearch");

	await page.keyboard.press("ArrowRight");
	await expectFocused(page, { name: "Keyboard navigation" });

	await viewer.search.input.fill("Assert");
	await expect(viewer.search.resultItems.first()).toBeVisible();
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowRight");
	await expect
		.poll(async () => (await focusedBar(page))?.name)
		.toBe("Keyboard navigation");
});

test("vertical navigation scrolls the focused bar into view", async ({
	page,
	request,
}) => {
	const builder = new TraceDataBuilder(
		generateTraceId("kbdnavscroll"),
		Date.now(),
	).addTestSpan("Deep browser rows", 4000);
	builder.addStepSpanAndGetId("Load", 3000, { startOffsetMs: 500 });
	// Overlapping requests stack into one row each.
	for (let index = 0; index < 20; index++) {
		builder.addCustomSpan({
			serviceName: "playwright-browser",
			scopeName: "playwright-browser",
			name: `Request ${index}`,
			kind: SpanKind.CLIENT,
			startOffsetMs: 1000 + index * 10,
			durationMs: 1500,
		});
	}
	await builder.send(request);

	const viewer = new TraceViewerPage(page);
	await viewer.loadTraceFromApi(builder.getTraceId());
	await expect(viewer.header.testName).toHaveText("Deep browser rows");
	await expect(viewer.browserSpans.spanByName("Request 0")).toBeVisible();

	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowDown");
	await expectFocused(page, { name: "Load" });
	for (let index = 0; index < 20; index++) {
		await page.keyboard.press("ArrowDown");
		await expectFocused(page, {
			name: `Request ${index}`,
			region: "Browser Spans",
		});
	}
	for (let index = 18; index >= 0; index--) {
		await page.keyboard.press("ArrowUp");
		await expectFocused(page, {
			name: `Request ${index}`,
			region: "Browser Spans",
		});
	}
	await expectNoHorizontalScroll(page);
});

test.describe("with motion", () => {
	test.use({ reducedMotion: "no-preference" });

	async function waitForStillness(page: Page) {
		await expect
			.poll(() => page.evaluate(() => document.getAnimations().length))
			.toBe(0);
	}

	/**
	 * Goes to Open page, zooms in on the line locked at its center (3000ms),
	 * scrolls the timeline past Click, then presses Down, starting the pan
	 * back onto Click. Each scrolled pixel moves the view 2.5ms.
	 */
	async function startPanOntoClick(
		page: Page,
		viewer: TraceViewerPage,
		scrollPx = 1000,
	) {
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("ArrowLeft");
		await expectFocused(page, { name: "Open page" });
		await waitForStillness(page);
		// Three 2x steps: 2625-3875ms in view.
		await viewer.wheelTimelineAtRatio(0.5, -200, { shift: true, repeat: 3 });
		await page.mouse.wheel(scrollPx, 0);
		// Click has left the comfortable middle of the view, so Down pans.
		await expect
			.poll(() =>
				page.evaluate(() => {
					// Bars out of view are not rendered at all.
					const click = document.querySelector('[data-span-name="Click"]');
					const plot = document
						.querySelector("[data-timeline-plot]")!
						.getBoundingClientRect();
					return (
						!click ||
						click.getBoundingClientRect().left < plot.left + plot.width * 0.05
					);
				}),
			)
			.toBe(true);
		await waitForStillness(page);
		await page.keyboard.press("ArrowDown");
	}

	/** Selects Click from search, starting the zoom to fit it. */
	async function startZoomOntoClick(viewer: TraceViewerPage) {
		await viewer.search.input.fill("Click");
		await viewer.search.resultItems
			.filter({ hasText: "Click" })
			.filter({ hasNotText: "request" })
			.first()
			.click();
	}

	test("arrow key moves pan without zooming and keep labels shown", async ({
		page,
		request,
	}) => {
		const { viewer } = await sendNavigationTrace(
			page,
			request,
			"kbdnavmotionpan",
		);
		await startPanOntoClick(page, viewer);

		const transforms = await page.evaluate(() =>
			document.getAnimations().map((animation) =>
				(animation.effect as KeyframeEffect)
					.getKeyframes()
					.map((keyframe) => keyframe.transform)
					.join(" -> "),
			),
		);
		expect(transforms.some((t) => t.includes("translateX"))).toBe(true);
		for (const transform of transforms.filter((t) => t.includes("scaleX"))) {
			expect(transform).toMatch(/scaleX\(1\)/);
		}
		// Only zooming stretches text, so labels stay shown through a pan.
		const labelOpacities = () =>
			page.evaluate(() => [
				...new Set(
					[...document.querySelectorAll("[data-span-label]")].map(
						(label) => getComputedStyle(label).opacity,
					),
				),
			]);
		expect(await labelOpacities()).toEqual(["1"]);

		await waitForStillness(page);
		await expectFocused(page, { name: "Click" });
	});

	test("search selection zooms, animating and settling on the span", async ({
		page,
		request,
	}) => {
		const { viewer } = await sendNavigationTrace(page, request, "kbdnavmotion");
		await startZoomOntoClick(viewer);

		const transforms = await page.evaluate(() =>
			document.getAnimations().map((animation) =>
				(animation.effect as KeyframeEffect)
					.getKeyframes()
					.map((keyframe) => keyframe.transform)
					.join(" -> "),
			),
		);
		expect(transforms.some((t) => t.includes("scaleX"))).toBe(true);
		// Zooming stretches text, so labels hide until the move settles.
		const labelOpacities = () =>
			page.evaluate(() => [
				...new Set(
					[...document.querySelectorAll("[data-span-label]")].map(
						(label) => getComputedStyle(label).opacity,
					),
				),
			]);
		expect(await labelOpacities()).toEqual(["0"]);

		await expect
			.poll(() => page.evaluate(() => document.getAnimations().length))
			.toBe(0);
		await expect.poll(labelOpacities).toEqual(["1"]);
		const click = await expectFocused(page, { name: "Click" });
		expect(click.widthFraction).toBeGreaterThanOrEqual(0.14);
		expect(click.widthFraction).toBeLessThanOrEqual(0.61);
	});

	test("the locked line moves with the bars mid-animation", async ({
		page,
		request,
	}) => {
		const { viewer } = await sendNavigationTrace(
			page,
			request,
			"kbdnavmotionline",
		);
		await startPanOntoClick(page, viewer);

		const samples = await page.evaluate(async () => {
			const results: Array<{ lineX: number; offset: number }> = [];
			while (document.getAnimations().length > 0 || results.length === 0) {
				const line = document
					.querySelector("[data-locked-time-line]")!
					.getBoundingClientRect();
				const bar = document
					.querySelector<HTMLElement>('[data-span-name="Click"]')!
					.getBoundingClientRect();
				// Click spans 2990-3010ms; the line is locked at its center.
				const lineX = line.left + line.width / 2;
				results.push({ lineX, offset: lineX - (bar.left + bar.width / 2) });
				await new Promise(requestAnimationFrame);
			}
			return results;
		});
		const lineXs = samples.map((sample) => sample.lineX);
		expect(samples.length).toBeGreaterThan(3);
		expect(Math.max(...lineXs) - Math.min(...lineXs)).toBeGreaterThan(20);
		for (const sample of samples) {
			expect(Math.abs(sample.offset)).toBeLessThan(2);
		}
	});

	test("a wheel zoom mid-animation takes over from what is on screen", async ({
		page,
		request,
	}) => {
		const { viewer } = await sendNavigationTrace(
			page,
			request,
			"kbdnavmotionwheel",
		);
		// A short scroll keeps the locked line in view, so the wheel zooms
		// around it.
		await startPanOntoClick(page, viewer, 140);

		const timeline = await viewer.timelineContent.boundingBox();
		const result = await page.evaluate(async (box) => {
			await new Promise((resolve) => setTimeout(resolve, 50));
			const measure = () => {
				const bar = document
					.querySelector<HTMLElement>('[data-span-name="Click"]')!
					.getBoundingClientRect();
				const line = document
					.querySelector("[data-locked-time-line]")!
					.getBoundingClientRect();
				return {
					barLeft: bar.left,
					barWidth: bar.width,
					// Click spans 2990-3010ms and the line is locked at 3000ms.
					lineToBarCenter:
						line.left + line.width / 2 - (bar.left + bar.width / 2),
				};
			};
			const before = measure();
			const animating = document.getAnimations().length > 0;
			// The smallest zoom step, centered on the locked line.
			document
				.querySelector('[role="region"][aria-label="Trace timeline"]')!
				.dispatchEvent(
					new WheelEvent("wheel", {
						deltaY: -1,
						shiftKey: true,
						clientX: box.x + box.width / 2,
						clientY: box.y + box.height / 2,
						bubbles: true,
						cancelable: true,
					}),
				);
			// Solid applies the zoom at the next microtask, before any frame.
			await Promise.resolve();
			const after = measure();
			const running = document
				.getAnimations()
				.filter(
					(animation) =>
						animation.playState === "running" &&
						(animation instanceof CSSTransition
							? animation.transitionProperty !== "opacity"
							: true),
				).length;
			return { before, after, animating, running };
		}, timeline!);

		expect(result.animating).toBe(true);
		expect(result.running).toBe(0);
		expect(Math.abs(result.before.lineToBarCenter)).toBeLessThan(2);
		// Nothing jumps: the bar keeps its on-screen size and place.
		expect(result.after.barWidth / result.before.barWidth).toBeGreaterThan(1);
		expect(result.after.barWidth / result.before.barWidth).toBeLessThan(1.05);
		expect(Math.abs(result.after.lineToBarCenter)).toBeLessThan(2);
		expect(
			Math.abs(
				result.after.barLeft +
					result.after.barWidth / 2 -
					(result.before.barLeft + result.before.barWidth / 2),
			),
		).toBeLessThan(2);
	});

	test("clicking a moving bar locks the time under the pointer", async ({
		page,
		request,
	}) => {
		const { viewer } = await sendNavigationTrace(
			page,
			request,
			"kbdnavmotionclick",
		);
		await startZoomOntoClick(viewer);
		await page.keyboard.press("Escape");

		const animating = await page.evaluate(async () => {
			await new Promise((resolve) => setTimeout(resolve, 50));
			const bar = document
				.querySelector<HTMLElement>('[data-span-name="Click"]')!
				.getBoundingClientRect();
			const init = {
				clientX: bar.left + bar.width / 2,
				clientY: bar.top + bar.height / 2,
				button: 0,
				bubbles: true,
			};
			const animating = document.getAnimations().length > 0;
			document
				.elementFromPoint(init.clientX, init.clientY)!
				.dispatchEvent(new MouseEvent("mousedown", init));
			document.dispatchEvent(new MouseEvent("mouseup", init));
			return animating;
		});
		expect(animating).toBe(true);

		// Click spans 2990-3010ms; its center is 3000ms.
		const lockedMs = viewer.header.root.getByTestId("header-time");
		await expect(lockedMs).toHaveText(/^\d+ms$/);
		const ms = Number((await lockedMs.textContent())!.slice(0, -2));
		expect(ms).toBeGreaterThanOrEqual(2997);
		expect(ms).toBeLessThanOrEqual(3003);
	});
});
