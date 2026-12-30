import { expect } from "@playwright/test";
import { test } from "../dist/fixture.mjs";

// ./test-metadata-reporter.ts verifies the root `playwright.test` span
// attributes written for these tests and ./test-metadata.setup.spec.ts.
test.describe(
	"billing suite",
	{
		tag: ["@billing", "@shared"],
		annotation: { type: "epic", description: "subscriptions" },
	},
	() => {
		test(
			"emits project, tag, and annotation metadata @inline",
			{
				tag: ["@smoke", "@shared"],
				annotation: [
					{ type: "issue", description: "https://example.com/issues/42" },
					{ type: "slow" },
				],
			},
			async () => {
				test.info().annotations.push(
					{ type: "owner", description: "payments" },
					{ type: "flag" },
					{ type: "issue", description: "https://example.com/issues/42" },
					{
						type: "endformTestAttemptOtelTraceURL",
						description: "https://endform.dev/trace/internal-only",
					},
				);
				expect(true).toBe(true);
			},
		);
	},
);

test("omits empty tags and user annotations", async () => {
	expect(true).toBe(true);
});
