import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	ATTR_CODE_COLUMN_NUMBER,
	ATTR_CODE_FILE_PATH,
	ATTR_CODE_LINE_NUMBER,
} from "../src/reporter/otel-attributes";
import {
	ATTR_TEST_STEP_CATEGORY,
	ATTR_TEST_STEP_PARAM_PREFIX,
	ATTR_TEST_STEP_SUBTITLE,
	ATTR_TEST_STEP_TITLE,
	TEST_STEP_SPAN_NAME,
} from "../src/reporter/reporter-attributes";
import type { Span } from "../src/shared/otel";
import { DEFAULT_ROOT_DIR, runReporterTest } from "./reporter-harness";

vi.mock("../src/reporter/sender", () => ({
	sendSpans: vi.fn(),
}));

import { sendSpans } from "../src/reporter/sender";

/**
 * A step as Playwright's `stepBegin` event reports it, and so as Endform's
 * runner reads it: `extra` holds the event's fields beside the ones every
 * step has.
 */
interface StepBegin {
	category: string;
	title: string;
	extra: { subtitle?: string; params?: Record<string, unknown> };
}

const BASE_URL = "http://localhost:3000";

/**
 * Steps as Playwright reported them in a test run, one of each kind a test
 * model reads.
 */
const STEPS: Array<[version: string, step: StepBegin]> = [
	// Before 1.63 there are no params or subtitles: the title holds them.
	["1.62", pwApi("Fill \"ana-8f3a@test.dev\" getByLabel('Email')")],
	["1.62", pwApi("Click getByRole('listitem').filter({ hasText: /Gam/ })")],
	["1.62", pwApi('Navigate to "/orders/8f3a?session=3l5eml&tab"')],
	["1.62", pwApi('Wait for load state "networkidle"')],
	["1.62", expectStep("Expect \"not toBeVisible\" locator('#hidden')")],
	["1.62", expectStep("the heading is shown getByRole('heading')")],
	["1.62", pwApi('POST "/api/orders?market=SE"')],
	// `waitForURL` on a page already at the URL.
	["1.63", pwApi('Wait for load state "load"')],
	["1.65", pwApi("Wait for load state")],
	[
		"1.65",
		pwApi("Navigate", {
			subtitle: "localhost:3000/orders/8f3a?session=3l5eml&tab",
			params: { url: `${BASE_URL}/orders/8f3a?session=3l5eml&tab#items` },
		}),
	],
	[
		"1.65",
		pwApi('Fill "ana-8f3a@test.dev"', {
			subtitle: "getByLabel('Email')",
			params: { locator: "getByLabel('Email')", value: "ana-8f3a@test.dev" },
		}),
	],
	[
		"1.65",
		pwApi('Press "Tab"', {
			subtitle: "getByLabel('Email')",
			params: { locator: "getByLabel('Email')", key: "Tab" },
		}),
	],
	["1.65", pwApi('Press "Escape"', { params: { key: "Escape" } })],
	[
		"1.65",
		pwApi("Select option", {
			subtitle: "getByLabel('Market')",
			params: {
				locator: "getByLabel('Market')",
				options: [{ valueOrLabel: "DK" }],
			},
		}),
	],
	[
		"1.65",
		pwApi("Select option", {
			subtitle: "getByLabel('Market')",
			params: {
				locator: "getByLabel('Market')",
				options: [{ label: "Sweden" }],
			},
		}),
	],
	[
		"1.65",
		pwApi("Click", {
			subtitle: "locator('#out')",
			params: { locator: "locator('#out')", position: { x: 2, y: 2 } },
		}),
	],
	[
		"1.65",
		pwApi("Click", {
			subtitle: "getByText('Beta', { exact: true })",
			params: {
				locator: "getByText('Beta', { exact: true })",
				button: "right",
			},
		}),
	],
	[
		"1.65",
		pwApi("Click", {
			subtitle: "getByRole('listitem').filter({ hasText: /Gam/ })",
			params: { locator: "getByRole('listitem').filter({ hasText: /Gam/ })" },
		}),
	],
	// `page.mouse.click(10, 10)`.
	["1.65", pwApi("Click", { params: { x: 10, y: 10 } })],
	[
		"1.65",
		pwApi("POST", {
			subtitle: "localhost:3000/api/orders?market=SE",
			params: { url: `${BASE_URL}/api/orders?market=SE`, method: "POST" },
		}),
	],
	// A regular expression is reported as `{}`.
	[
		"1.65",
		expectStep('Expect "toHaveText"', {
			subtitle: "locator('#out')",
			params: { locator: "locator('#out')", expected: {} },
		}),
	],
	["1.65", expectStep('Expect "toHaveURL"', { params: { expected: {} } })],
	[
		"1.65",
		expectStep('Expect "toHaveText"', {
			subtitle: "locator('li')",
			params: {
				locator: "locator('li')",
				expected: ["Alpha", "Beta", "Gamma"],
			},
		}),
	],
	[
		"1.65",
		expectStep('Expect "not toBeVisible"', {
			subtitle: "locator('#hidden')",
			params: { locator: "locator('#hidden')" },
		}),
	],
	[
		"1.65",
		expectStep("the heading is shown", {
			subtitle: "getByRole('heading')",
			params: { locator: "getByRole('heading')" },
		}),
	],
	[
		"1.65",
		expectStep("id jtvj5d should be a string", {
			params: { expected: "string" },
		}),
	],
	["1.65", expectStep('Expect "soft toBe"', { params: { expected: 3 } })],
	["1.65", expectStep('Expect "poll toBe"', { params: { expected: 3 } })],
	[
		"1.65",
		expectStep('Expect "toPass"', {
			params: { expected: { intervals: [10] } },
		}),
	],
	[
		"1.65",
		expectStep('Expect "toEqual"', {
			params: { expected: { ok: true, id: "jtvj5d" } },
		}),
	],
	["1.65", expectStep('Expect "toHaveTitle"')],
	["1.65", { category: "test.step", title: "Create order jyc5oj", extra: {} }],
	[
		"1.65",
		{
			category: "test.step",
			title: "Pay for order",
			extra: {
				subtitle: "jyc5oj",
				params: {
					orderId: "jyc5oj",
					market: "SE",
					count: 2,
					express: false,
					missing: null,
					address: { street: "Main", city: "Malmö" },
					lines: [{ sku: "a1", quantity: 1 }],
					empty: {},
				},
			},
		},
	],
];

const START_TIME = new Date("2025-11-06T10:00:00.123Z");
const LOCATION = {
	file: `${DEFAULT_ROOT_DIR}/checkout.spec.ts`,
	line: 12,
	column: 7,
};

describe("PlaywrightOpentelemetryReporter - step fields", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it.each(STEPS)(
		"gives back a step from Playwright %s as it was reported: %j",
		async (_version, step) => {
			await runReporterTest({
				test: { title: "checkout" },
				result: {
					steps: [
						{
							category: step.category,
							title: step.title,
							...step.extra,
							startTime: START_TIME,
							location: LOCATION,
						},
					],
				},
			});
			const span = vi
				.mocked(sendSpans)
				.mock.calls[0][0].find((span) => span.name === TEST_STEP_SPAN_NAME);

			expect(readStep(span!)).toStrictEqual({
				category: step.category,
				title: step.title,
				extra: {
					...step.extra,
					...(step.extra.params && {
						params: paramTexts(step.extra.params),
					}),
				},
				startTimeMs: START_TIME.getTime(),
				location: { ...LOCATION, file: "checkout.spec.ts" },
			});
		},
	);
});

/**
 * A step read back from its span, as a model build reads it: each param as
 * text, a string as it is and any other value as JSON.
 */
function readStep(span: Span) {
	const attributes = span.attributes;
	const extra: { subtitle?: string; params?: Record<string, string> } = {};
	if (attributes[ATTR_TEST_STEP_SUBTITLE] !== undefined) {
		extra.subtitle = attributes[ATTR_TEST_STEP_SUBTITLE] as string;
	}
	const params = Object.entries(attributes).filter(([key]) =>
		key.startsWith(ATTR_TEST_STEP_PARAM_PREFIX),
	);
	if (params.length > 0) {
		extra.params = Object.fromEntries(
			params.map(([key, value]) => [
				key.slice(ATTR_TEST_STEP_PARAM_PREFIX.length),
				typeof value === "string" ? value : JSON.stringify(value),
			]),
		);
	}
	return {
		category: attributes[ATTR_TEST_STEP_CATEGORY],
		title: attributes[ATTR_TEST_STEP_TITLE],
		extra,
		startTimeMs: span.startTime.getTime(),
		location: {
			file: attributes[ATTR_CODE_FILE_PATH],
			line: attributes[ATTR_CODE_LINE_NUMBER],
			column: attributes[ATTR_CODE_COLUMN_NUMBER],
		},
	};
}

/**
 * The params as Endform's runner reads them from the step event: a string as
 * it is, and any other value as JSON with the keys of each object in order.
 */
function paramTexts(params: Record<string, unknown>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(params).map(([key, value]) => [
			key,
			typeof value === "string" ? value : JSON.stringify(sortedKeys(value)),
		]),
	);
}

function sortedKeys(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(sortedKeys);
	}
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(
			Object.entries(value)
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([key, item]) => [key, sortedKeys(item)]),
		);
	}
	return value;
}

function pwApi(title: string, extra: StepBegin["extra"] = {}): StepBegin {
	return { category: "pw:api", title, extra };
}

function expectStep(title: string, extra: StepBegin["extra"] = {}): StepBegin {
	return { category: "expect", title, extra };
}
