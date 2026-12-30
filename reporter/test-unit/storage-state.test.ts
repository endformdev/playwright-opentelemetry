import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	ATTR_CONTEXT_STORAGE_STATE,
	ATTR_CONTEXT_STORAGE_STATE_COOKIE_COUNT,
	ATTR_CONTEXT_STORAGE_STATE_ORIGINS,
	getProjectRawStorageState,
	parseStorageStateHandoff,
	sanitizeStorageState,
	sanitizeStorageStatePath,
	storageStateAttributes,
} from "../src/shared/storage-state";

describe("storageState sanitization", () => {
	const rootDir = "/Users/alice/repo/test-e2e";

	it("omits undefined, null, empty strings, and unrecognized objects", () => {
		expect(sanitizeStorageState(undefined, rootDir)).toBeUndefined();
		expect(sanitizeStorageState(null, rootDir)).toBeUndefined();
		expect(sanitizeStorageState("", rootDir)).toBeUndefined();
		expect(sanitizeStorageState("   ", rootDir)).toBeUndefined();
		expect(sanitizeStorageState("/", rootDir)).toBeUndefined();
		expect(sanitizeStorageState(".", rootDir)).toBeUndefined();
		expect(sanitizeStorageState(42, rootDir)).toBeUndefined();
		expect(sanitizeStorageState([], rootDir)).toBeUndefined();
		expect(sanitizeStorageState({}, rootDir)).toBeUndefined();
		expect(storageStateAttributes(undefined)).toBeUndefined();
	});

	it("normalizes relative string paths with forward slashes", () => {
		expect(sanitizeStorageState(".auth/owner.json", rootDir)).toEqual({
			kind: "path",
			path: ".auth/owner.json",
		});
		expect(sanitizeStorageState("./.auth/owner.json", rootDir)).toEqual({
			kind: "path",
			path: ".auth/owner.json",
		});
		expect(sanitizeStorageState(".auth\\nested\\owner.json", rootDir)).toEqual({
			kind: "path",
			path: ".auth/nested/owner.json",
		});
		expect(sanitizeStorageState("../.auth/owner.json", rootDir)).toEqual({
			kind: "path",
			path: "../.auth/owner.json",
		});
	});

	it("makes relative paths inside rootDir relative to rootDir", () => {
		const cwdRootDir = path.resolve("test-e2e");
		expect(
			sanitizeStorageStatePath("test-e2e/fixtures/auth.json", cwdRootDir),
		).toBe("fixtures/auth.json");
	});

	it("makes absolute paths inside rootDir relative with forward slashes", () => {
		expect(
			sanitizeStorageState(
				"/Users/alice/repo/test-e2e/.auth/owner.json",
				rootDir,
			),
		).toEqual({
			kind: "path",
			path: ".auth/owner.json",
		});
		expect(
			sanitizeStorageState(
				"/Users/alice/repo/test-e2e/nested/../.auth/admin.json",
				rootDir,
			),
		).toEqual({
			kind: "path",
			path: ".auth/admin.json",
		});
		expect(
			sanitizeStorageState(
				"C:\\Users\\alice\\repo\\test-e2e\\.auth\\owner.json",
				"C:\\Users\\alice\\repo\\test-e2e",
			),
		).toEqual({
			kind: "path",
			path: ".auth/owner.json",
		});
	});

	it("reduces absolute paths outside rootDir to safe basenames without leaking host paths", () => {
		const outsidePaths = [
			"/Users/alice/secrets/company/owner.json",
			"/Users/alice/repo/test-e2e-other/.auth/owner.json",
			"/tmp/playwright-auth-xyz/owner.json",
			"C:\\Users\\alice\\AppData\\Local\\Temp\\owner.json",
			"\\\\fileserver\\private\\owner.json",
		];

		for (const rawPath of outsidePaths) {
			const sanitized = sanitizeStorageState(rawPath, rootDir);
			expect(sanitized).toEqual({ kind: "path", path: "owner.json" });
			const serialized = JSON.stringify(storageStateAttributes(sanitized));
			expect(serialized).not.toContain("alice");
			expect(serialized).not.toContain("secrets");
			expect(serialized).not.toContain("AppData");
			expect(serialized).not.toContain("fileserver");
		}

		// Also safe when rootDir is absent.
		expect(sanitizeStorageStatePath("/Users/alice/.auth/owner.json")).toBe(
			"owner.json",
		);
		expect(sanitizeStorageStatePath("C:\\")).toBeUndefined();
	});

	it("distinguishes explicit empty storageState reset from unset", () => {
		const empty = sanitizeStorageState({ cookies: [], origins: [] }, rootDir);
		expect(empty).toEqual({ kind: "empty" });
		expect(storageStateAttributes(empty)).toEqual({
			[ATTR_CONTEXT_STORAGE_STATE]: "empty",
		});
	});

	it("summarizes inline storageState with zero leakage of cookies, localStorage, indexedDB, credentials, or URL secrets", () => {
		const inline = {
			cookies: [
				{
					name: "session_cookie_name",
					value: "cookie-secret-val-998877",
					domain: "internal-secret.example.com",
					path: "/private-admin",
					expires: -1,
					httpOnly: true,
					secure: true,
					sameSite: "Strict",
				},
				{
					name: "csrf_cookie_name",
					value: "csrf-secret-val-112233",
					domain: "app.example.com",
					path: "/",
					expires: -1,
					httpOnly: false,
					secure: true,
					sameSite: "Lax",
				},
			],
			origins: [
				{
					origin:
						"https://alice:secret-url-pass@app.example.com:8443/hidden-path?token=secret-query-val#secret-hash",
					localStorage: [
						{ name: "auth_access_key", value: "ls-secret-val-445566" },
						{ name: "auth_refresh_key", value: "ls-refresh-secret-778899" },
					],
					indexedDB: [
						{
							name: "secret-idb-name",
							version: 1,
							stores: [{ name: "tokens", records: [{ value: "idb-secret" }] }],
						},
					],
				},
				{
					// Duplicate origin should be deduplicated.
					origin: "https://app.example.com:8443",
					localStorage: [{ name: "theme", value: "dark" }],
				},
				{
					origin: "http://127.0.0.1:3000",
					localStorage: [{ name: "user_email", value: "alice@private.test" }],
				},
				{
					// Non-network and invalid origins are dropped safely.
					origin: "file:///Users/alice/private.html",
					localStorage: [],
				},
				{
					origin: "not-a-valid-origin-secret",
					localStorage: [],
				},
			],
			credentials: [
				{
					credentialId: "webauthn-cred-id-secret",
					privateKey: "webauthn-private-key-secret",
				},
			],
		};

		const sanitized = sanitizeStorageState(inline, rootDir);
		expect(sanitized).toEqual({
			kind: "inline",
			cookieCount: 2,
			origins: ["https://app.example.com:8443", "http://127.0.0.1:3000"],
		});

		const attrs = storageStateAttributes(sanitized);
		expect(attrs).toEqual({
			[ATTR_CONTEXT_STORAGE_STATE]: "inline",
			[ATTR_CONTEXT_STORAGE_STATE_COOKIE_COUNT]: 2,
			[ATTR_CONTEXT_STORAGE_STATE_ORIGINS]: [
				"https://app.example.com:8443",
				"http://127.0.0.1:3000",
			],
		});

		const serialized = JSON.stringify({ sanitized, attrs });
		for (const forbidden of [
			"session_cookie_name",
			"cookie-secret-val-998877",
			"internal-secret.example.com",
			"/private-admin",
			"csrf_cookie_name",
			"csrf-secret-val-112233",
			"alice",
			"secret-url-pass",
			"hidden-path",
			"secret-query-val",
			"secret-hash",
			"auth_access_key",
			"ls-secret-val-445566",
			"auth_refresh_key",
			"ls-refresh-secret-778899",
			"secret-idb-name",
			"idb-secret",
			"user_email",
			"private.test",
			"private.html",
			"not-a-valid-origin-secret",
			"webauthn-cred-id-secret",
			"webauthn-private-key-secret",
		]) {
			expect(serialized).not.toContain(forbidden);
		}
	});

	it("omits origins attribute when inline storageState has only cookies", () => {
		const sanitized = sanitizeStorageState({
			cookies: [{ name: "sid", value: "secret", domain: "a.test", path: "/" }],
			origins: [],
		});
		expect(sanitized).toEqual({ kind: "inline", cookieCount: 1, origins: [] });
		expect(storageStateAttributes(sanitized)).toEqual({
			[ATTR_CONTEXT_STORAGE_STATE]: "inline",
			[ATTR_CONTEXT_STORAGE_STATE_COOKIE_COUNT]: 1,
		});
	});

	it("parses and defensively re-sanitizes handoff payloads", () => {
		const handoff = parseStorageStateHandoff(
			JSON.stringify({
				hasDefaultStorageState: true,
				defaultStorageState: {
					kind: "path",
					path: "/Users/alice/secrets/owner.json",
				},
				contexts: [
					{
						storageState: {
							kind: "inline",
							cookieCount: 1,
							origins: [
								"https://user:pass@app.example.com/path?secret=1",
								"not-a-url",
							],
						},
						location: { file: "auth\\test.spec.ts", line: 12, column: 20 },
					},
					{
						// Explicit undefined storageState entry is preserved for order matching.
						location: { file: "auth/test.spec.ts", line: 12, column: 20 },
					},
					{
						// Invalid storageState entry is dropped.
						storageState: { kind: "inline", cookieCount: -1, origins: [] },
					},
				],
			}),
		);

		expect(handoff).toEqual({
			hasDefaultStorageState: true,
			defaultStorageState: { kind: "path", path: "owner.json" },
			contexts: [
				{
					storageState: {
						kind: "inline",
						cookieCount: 1,
						origins: ["https://app.example.com"],
					},
					location: { file: "auth/test.spec.ts", line: 12, column: 20 },
				},
				{
					location: { file: "auth/test.spec.ts", line: 12, column: 20 },
				},
			],
		});

		expect(() => parseStorageStateHandoff("null")).toThrow();
		expect(() => parseStorageStateHandoff("{}")).toThrow();
	});

	it("reads project storageState from use.storageState or use.contextOptions.storageState", () => {
		expect(
			getProjectRawStorageState({ use: { storageState: ".auth/owner.json" } }),
		).toBe(".auth/owner.json");
		expect(
			getProjectRawStorageState({
				use: { contextOptions: { storageState: ".auth/fallback.json" } },
			}),
		).toBe(".auth/fallback.json");
		expect(
			getProjectRawStorageState({
				use: {
					storageState: { cookies: [], origins: [] },
					contextOptions: { storageState: ".auth/fallback.json" },
				},
			}),
		).toEqual({ cookies: [], origins: [] });
		expect(getProjectRawStorageState(undefined)).toBeUndefined();
	});
});
