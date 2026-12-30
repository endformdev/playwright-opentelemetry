export const TEST_SPAN_NAME = "playwright.test" as const;
export const TEST_STEP_SPAN_NAME = "playwright.test.step" as const;
export const ATTR_TEST_STEP_NAME = "test.step.name" as const;
/** Playwright's step title, e.g. `Click` or `Expect "toBeVisible"` */
export const ATTR_TEST_STEP_TITLE = "test.step.title" as const;
/** What the step acted on, e.g. the locator of a `Click` or the url of a `Navigate` */
export const ATTR_TEST_STEP_SUBTITLE = "test.step.subtitle" as const;
/**
 * Prefix for the step's reported params, e.g. `test.step.param.locator`. A
 * string, number, boolean or array of strings is its value. Any other value,
 * `null` included, is JSON with the keys of each object in order.
 */
export const ATTR_TEST_STEP_PARAM_PREFIX = "test.step.param." as const;
export const ATTR_TEST_STEP_CATEGORY = "test.step.category" as const;
export const ATTR_TEST_PHASE = "playwright.test.phase" as const;
/**
 * Fixture names declared by the test function's parameter destructuring,
 * excluding `playwright-opentelemetry` internals. Omitted when the test
 * function could not be inspected (e.g. reporter-only mode).
 */
export const ATTR_TEST_FIXTURES = "playwright.test.fixtures" as const;
/**
 * Worker-scoped fixtures initialized earlier in the same worker process that
 * remain live during this test (excluding Playwright and
 * `playwright-opentelemetry` internal fixtures). Uses Playwright's fixture step
 * title (which reflects a fixture's custom `{ title }` option when set).
 */
export const ATTR_WORKER_REUSED_FIXTURES =
	"playwright.worker.reused_fixtures" as const;
/** `beforeAll` hooks run earlier in the same worker for an active ancestor suite and reused by this test. */
export const ATTR_WORKER_REUSED_BEFORE_ALL =
	"playwright.worker.reused_before_all" as const;
/** 0-based count of tests run so far in this worker process (0 on a cold/restarted worker). */
export const ATTR_WORKER_TEST_INDEX = "playwright.worker.test_index" as const;
