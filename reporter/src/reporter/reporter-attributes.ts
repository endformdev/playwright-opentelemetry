export const TEST_SPAN_NAME = "playwright.test" as const;
export const TEST_STEP_SPAN_NAME = "playwright.test.step" as const;
export const ATTR_TEST_STEP_NAME = "test.step.name" as const;
/** Playwright's step title, e.g. `Click` or `Expect "toBeVisible"` */
export const ATTR_TEST_STEP_TITLE = "test.step.title" as const;
/** What the step acted on, e.g. the locator of a `Click` or the url of a `Navigate` */
export const ATTR_TEST_STEP_SUBTITLE = "test.step.subtitle" as const;
/** Prefix for the step's reported params, e.g. `test.step.param.locator` */
export const ATTR_TEST_STEP_PARAM_PREFIX = "test.step.param." as const;
/**
 * The step's `params` as Playwright reported them, whole, as JSON. Left out
 * when Playwright reported none, as before 1.63.
 */
export const ATTR_TEST_STEP_PARAMS = "test.step.params" as const;
/**
 * Where the step is among the test's steps as Playwright reported them: a
 * step, then the steps inside it, then the next step, counting from 0. Steps
 * inside the same step are in this order, also when they started in the same
 * millisecond.
 */
export const ATTR_TEST_STEP_INDEX = "test.step.index" as const;
/**
 * Where Playwright located the step, when `code.*` holds another place: the
 * file relative to the config's `rootDir` when it is absolute, as
 * `code.file.path` is, and its line and column.
 */
export const ATTR_TEST_STEP_LOCATION_FILE_PATH =
	"test.step.location.file.path" as const;
export const ATTR_TEST_STEP_LOCATION_LINE_NUMBER =
	"test.step.location.line.number" as const;
export const ATTR_TEST_STEP_LOCATION_COLUMN_NUMBER =
	"test.step.location.column.number" as const;
export const ATTR_TEST_STEP_CATEGORY = "test.step.category" as const;
export const ATTR_TEST_PHASE = "playwright.test.phase" as const;
