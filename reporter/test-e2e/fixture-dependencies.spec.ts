import { expect } from "@playwright/test";
import { test as base } from "../dist/fixture.mjs";

// ./fixture-dependencies-reporter.ts reads the exported OTLP trace ZIP for each
// test in this file and verifies `playwright.test.fixtures`,
// `playwright.worker.reused_fixtures`, `playwright.worker.reused_before_all`,
// `playwright.worker.test_index`, internal-fixture filtering, suite-scoped
// `beforeAll` ownership (including file-level, nested, anonymous, and
// same-titled describes), and that reused worker fixtures are not
// double-counted as setup steps on tests #2..N.

const test = base.extend<
	{
		customGreeting: string;
		userProfile: { name: string };
		ownerPage: { token: string; orgId: string };
		featureFlag: boolean;
		boxedHelper: string;
	},
	{
		workerPoolTag: string;
		seededOrg: { id: string };
		ownerAuth: { token: string; orgId: string };
		billingAccount: { plan: string };
		boxedWorkerSeed: string;
		lateWorker: { ready: boolean };
	}
>({
	// Worker-scoped option at file top-level isolates this spec into its own
	// dedicated fresh worker even when the full e2e suite runs together.
	workerPoolTag: ["default", { scope: "worker", option: true }],

	seededOrg: [
		// oxlint-disable-next-line no-empty-pattern -- Playwright requires an object pattern for fixture dependencies
		async ({}, use) => {
			await use({ id: "org-42" });
		},
		{ scope: "worker" },
	],

	ownerAuth: [
		async ({ seededOrg }, use) => {
			await use({ token: `token-${seededOrg.id}`, orgId: seededOrg.id });
		},
		{ scope: "worker" },
	],

	billingAccount: [
		async ({ seededOrg }, use) => {
			await use({ plan: `pro-${seededOrg.id}` });
		},
		{ scope: "worker" },
	],

	boxedWorkerSeed: [
		// oxlint-disable-next-line no-empty-pattern -- Playwright requires an object pattern for fixture dependencies
		async ({}, use) => {
			await use("worker-boxed-seed");
		},
		{ scope: "worker", box: true },
	],

	lateWorker: [
		// oxlint-disable-next-line no-empty-pattern -- Playwright requires an object pattern for fixture dependencies
		async ({}, use) => {
			await use({ ready: true });
		},
		{ scope: "worker" },
	],

	// oxlint-disable-next-line no-empty-pattern -- Playwright requires an object pattern for fixture dependencies
	customGreeting: async ({}, use) => {
		await use("hello");
	},

	userProfile: async ({ customGreeting }, use) => {
		await use({ name: `${customGreeting}-alice` });
	},

	ownerPage: async ({ ownerAuth, page }, use) => {
		void page;
		await use({ token: ownerAuth.token, orgId: ownerAuth.orgId });
	},

	featureFlag: [true, { option: true }],

	boxedHelper: [
		// oxlint-disable-next-line no-empty-pattern -- Playwright requires an object pattern for fixture dependencies
		async ({}, use) => {
			await use("boxed-helper-value");
		},
		{ box: true },
	],
});

test.describe.configure({ mode: "serial" });
test.use({ workerPoolTag: "fixture-dependencies-e2e", featureFlag: true });

test("reports declared test fixtures and filters internal fixtures", async ({
	customGreeting,
	userProfile,
	testTraceContext,
}) => {
	expect(customGreeting).toBe("hello");
	expect(userProfile.name).toBe("hello-alice");
	expect(testTraceContext.traceId).toMatch(/^[0-9a-f]{32}$/);
});

test.describe("option and boxed fixtures", () => {
	test("option and boxed test 1", async ({
		featureFlag,
		boxedHelper,
		boxedWorkerSeed,
	}) => {
		expect(featureFlag).toBe(true);
		expect(boxedHelper).toBe("boxed-helper-value");
		expect(boxedWorkerSeed).toBe("worker-boxed-seed");
	});

	test("option and boxed test 2", async ({
		featureFlag,
		boxedHelper,
		boxedWorkerSeed,
	}) => {
		expect(featureFlag).toBe(true);
		expect(boxedHelper).toBe("boxed-helper-value");
		expect(boxedWorkerSeed).toBe("worker-boxed-seed");
	});
});

test.describe("seeded suite", () => {
	let workspaceReady = false;

	test.beforeAll("seed workspace", async ({ seededOrg }) => {
		workspaceReady = seededOrg.id === "org-42";
	});

	test.describe("nested seeded suite", () => {
		test("worker reuse test 1 initializes worker fixtures and runs outer beforeAll", async ({
			ownerPage,
		}) => {
			expect(workspaceReady).toBe(true);
			expect(ownerPage.orgId).toBe("org-42");
		});
	});

	test("worker reuse test 2 reuses worker fixtures and outer beforeAll after nested describe exits", async ({
		ownerPage,
		seededOrg,
	}) => {
		expect(workspaceReady).toBe(true);
		expect(ownerPage.token).toBe("token-org-42");
		expect(seededOrg.id).toBe("org-42");
	});

	test("worker reuse test 3 initializes an additional worker fixture", async ({
		ownerPage,
		billingAccount,
	}) => {
		expect(ownerPage.orgId).toBe("org-42");
		expect(billingAccount.plan).toBe("pro-org-42");
	});
});

test.describe(() => {
	test.beforeAll("anonymous suite seed", async () => {});

	test.afterEach(async ({ lateWorker }) => {
		expect(lateWorker.ready).toBe(true);
	});

	test("anonymous describe test initializes afterEach worker fixture", async ({
		ownerPage,
	}) => {
		expect(ownerPage.orgId).toBe("org-42");
	});
});

test.describe("sibling suite after anonymous and seeded suites", () => {
	test("worker reuse test 4 keeps all worker fixtures including lateWorker and drops exited beforeAlls", async ({
		ownerPage,
	}) => {
		expect(ownerPage.orgId).toBe("org-42");
	});
});

test.describe("attachFixtureData handoff", () => {
	test.use({
		playwrightOpentelemetry: {
			storeTraceZip: true,
			attachFixtureData: true,
		},
	});

	test("attached handoff test preserves declared and reused fixtures", async ({
		seededOrg,
		ownerPage,
	}) => {
		expect(seededOrg.id).toBe("org-42");
		expect(ownerPage.token).toBe("token-org-42");
	});
});
