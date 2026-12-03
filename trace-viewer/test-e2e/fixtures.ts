import { test as base, expect } from "@playwright/test";

export * from "@playwright/test";

/** Solid's dev build names each diagnostic with a code, like `[STRICT_READ_UNTRACKED]` */
const SOLID_DIAGNOSTIC = /\[[A-Z][A-Z_]{4,}\]/;

/**
 * Fails a test that set off a Solid diagnostic. They are only reported by
 * Solid's dev build, which `pnpm test:e2e:dev` runs the suite against.
 */
export const test = base.extend<{ solidDiagnostics: void }>({
	solidDiagnostics: [
		async ({ context }, use) => {
			// Where each diagnostic came from, as Solid's messages don't say
			await context.addInitScript(() => {
				for (const level of ["warn", "error"] as const) {
					const log = console[level];
					console[level] = (...args: unknown[]) => {
						const [first] = args;
						if (
							typeof first === "string" &&
							/^\[[A-Z][A-Z_]{4,}\]/.test(first)
						) {
							args[0] = `${first}\n${new Error().stack}`;
						}
						log(...args);
					};
				}
			});
			const diagnostics: string[] = [];
			context.on("console", (message) => {
				if (SOLID_DIAGNOSTIC.test(message.text())) {
					diagnostics.push(message.text());
				}
			});
			context.on("weberror", (error) => {
				const text = String(error.error());
				if (SOLID_DIAGNOSTIC.test(text)) diagnostics.push(text);
			});
			await use();
			expect(diagnostics, "Solid diagnostics").toEqual([]);
		},
		{ auto: true },
	],
});
