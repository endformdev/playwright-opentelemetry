import { describe, expect, it } from "vitest";
import {
	formatKeyCaps,
	formatKeyToken,
	formatKeyTrailLabel,
	splitKeyChord,
} from "./keyOverlay";

describe("splitKeyChord", () => {
	it("splits modifier chords into individual tokens", () => {
		expect(splitKeyChord("Enter")).toEqual(["Enter"]);
		expect(splitKeyChord("Meta+K")).toEqual(["Meta", "K"]);
		expect(splitKeyChord("Control+Shift+ArrowDown")).toEqual([
			"Control",
			"Shift",
			"ArrowDown",
		]);
	});

	it("preserves literal plus keys", () => {
		expect(splitKeyChord("+")).toEqual(["+"]);
		expect(splitKeyChord("Control++")).toEqual(["Control", "+"]);
		expect(splitKeyChord("Meta+Shift++")).toEqual(["Meta", "Shift", "+"]);
	});
});

describe("formatKeyToken", () => {
	it("maps modifiers and named navigation keys to tactile keycap labels", () => {
		expect(formatKeyToken("Meta")).toBe("⌘");
		expect(formatKeyToken("Shift")).toBe("⇧");
		expect(formatKeyToken("Alt")).toBe("⌥");
		expect(formatKeyToken("Control")).toBe("Ctrl");
		expect(formatKeyToken("Enter")).toBe("↵ Enter");
		expect(formatKeyToken("Tab")).toBe("⇥ Tab");
		expect(formatKeyToken("Escape")).toBe("⎋ Esc");
		expect(formatKeyToken("Backspace")).toBe("⌫");
		expect(formatKeyToken("Delete")).toBe("⌦ Del");
		expect(formatKeyToken("ArrowDown")).toBe("↓");
		expect(formatKeyToken("Space")).toBe("Space");
		expect(formatKeyToken(" ")).toBe("Space");
	});

	it("formats DOM key codes and single lowercase letters cleanly", () => {
		expect(formatKeyToken("KeyA")).toBe("A");
		expect(formatKeyToken("Digit7")).toBe("7");
		expect(formatKeyToken("Numpad3")).toBe("3");
		expect(formatKeyToken("k")).toBe("K");
		expect(formatKeyToken("F12")).toBe("F12");
	});
});

describe("formatKeyCaps and formatKeyTrailLabel", () => {
	it("turns chords into keycap arrays and compact trail labels", () => {
		expect(formatKeyCaps("Meta+K")).toEqual(["⌘", "K"]);
		expect(formatKeyCaps("Shift+Tab")).toEqual(["⇧", "⇥ Tab"]);
		expect(formatKeyCaps("Control++")).toEqual(["Ctrl", "+"]);
		expect(formatKeyTrailLabel("Meta+K")).toBe("⌘ K");
		expect(formatKeyTrailLabel("ArrowDown")).toBe("↓");
		expect(formatKeyTrailLabel("Enter")).toBe("↵ Enter");
	});
});
