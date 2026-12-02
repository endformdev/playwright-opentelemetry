/**
 * Records the step fields corpus in ../test-e2e/step-fields-corpus: for each
 * test in ../test-e2e/step-fields.spec.ts, the steps Playwright reported and
 * the trace the reporter wrote for them. See ../test-e2e/step-fields-reporter.ts.
 *
 *   pnpm build && bun scripts/capture-step-fields.ts 1.62.1 1.63.0 1.65.1
 *
 * Each version runs in a project of its own, in a temporary directory, with a
 * copy of the built reporter: the fixture and the reporter load the
 * `@playwright/test` installed there, as they do in a user's project.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const versions = process.argv.slice(2);
if (versions.length === 0) {
	console.error(
		"Usage: bun scripts/capture-step-fields.ts <playwright version>...",
	);
	process.exit(1);
}

const reporterDir = path.resolve(import.meta.dirname, "..");
const corpusDir = path.join(reporterDir, "test-e2e", "step-fields-corpus");
const zipVersion = JSON.parse(
	fs.readFileSync(
		path.join(reporterDir, "node_modules", "@zip.js", "zip.js", "package.json"),
		"utf-8",
	),
).version;

const CONFIG = `import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
	testDir: "./test-e2e",
	reporter: [
		["./dist/reporter.mjs"],
		["./test-e2e/step-fields-reporter.ts"],
		["line"],
	],
	use: {
		playwrightOpentelemetry: { storeTraceZip: true },
		trace: "on",
	},
	projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
`;

for (const version of versions) {
	const project = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "step-fields-")),
	);
	try {
		fs.writeFileSync(
			path.join(project, "package.json"),
			JSON.stringify({
				name: "step-fields",
				private: true,
				type: "module",
				dependencies: {
					"@playwright/test": version,
					"@zip.js/zip.js": zipVersion,
				},
			}),
		);
		fs.writeFileSync(path.join(project, "playwright.config.ts"), CONFIG);
		fs.cpSync(path.join(reporterDir, "dist"), path.join(project, "dist"), {
			recursive: true,
		});
		for (const file of ["step-fields.spec.ts", "step-fields-reporter.ts"]) {
			fs.cpSync(
				path.join(reporterDir, "test-e2e", file),
				path.join(project, "test-e2e", file),
			);
		}

		const run = (command: string, args: string[]) =>
			execFileSync(command, args, {
				cwd: project,
				stdio: "inherit",
				env: { ...process.env, STEP_FIELDS_CORPUS_DIR: corpusDir },
			});
		run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"]);
		run("npx", ["playwright", "install", "chromium"]);
		fs.rmSync(path.join(corpusDir, `playwright-${version}`), {
			recursive: true,
			force: true,
		});
		run("npx", ["playwright", "test"]);
	} finally {
		fs.rmSync(project, { recursive: true, force: true });
	}
}
