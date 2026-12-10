import { describe, expect, it } from "vitest";
import { formatAttributeValue, formatFullAttributeValue } from "../formatters";

describe("SpanDetails attribute formatting", () => {
	it("preserves full strings over 200 characters in block mode while inline truncates", () => {
		const longValue = "x".repeat(350);

		expect(formatAttributeValue(longValue)).toBe(`${"x".repeat(200)}...`);
		expect(formatFullAttributeValue(longValue)).toBe(longValue);
		expect(formatFullAttributeValue(longValue).length).toBe(350);
	});

	it("formats multiline strings, arrays, numbers, and booleans without truncation", () => {
		const multiline = "line 1\nline 2\nline 3";

		expect(formatFullAttributeValue(multiline)).toBe(multiline);
		expect(formatFullAttributeValue(["first", "second"])).toBe("first\nsecond");
		expect(formatFullAttributeValue(42)).toBe("42");
		expect(formatFullAttributeValue(true)).toBe("true");
		expect(formatFullAttributeValue(false)).toBe("false");
	});
});
