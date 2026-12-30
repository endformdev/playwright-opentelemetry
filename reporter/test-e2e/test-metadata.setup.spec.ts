import { expect } from "@playwright/test";
import { test } from "../dist/fixture.mjs";

// Verified by ./test-metadata-reporter.ts alongside ./test-metadata.spec.ts.
test("metadata setup prerequisite", async () => {
	expect(true).toBe(true);
});
