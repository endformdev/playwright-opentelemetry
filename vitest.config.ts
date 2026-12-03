import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		projects: [
			{
				test: {
					name: "node",
					include: [
						"reporter/test-unit/**/*.test.ts",
						"trace-api/src/**/*.{test,spec}.{ts,tsx}",
					],
				},
			},
			{
				resolve: {
					conditions: ["browser", "development"],
				},
				ssr: {
					resolve: {
						conditions: ["browser", "development"],
					},
				},
				test: {
					name: "trace-viewer",
					include: ["trace-viewer/src/**/*.{test,spec}.{ts,tsx}"],
					server: {
						deps: {
							inline: [/^solid-js/],
						},
					},
				},
			},
		],
	},
});
