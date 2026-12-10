/**
 * Formats Playwright key names and chords (such as `"Enter"`, `"Meta+K"`,
 * `"Shift+Tab"`, or `"Control++"`) for display as tactile keycaps in the
 * action overlay.
 */

const KEY_LABELS: Record<string, string> = {
	Meta: "⌘",
	MetaLeft: "⌘",
	MetaRight: "⌘",
	Shift: "⇧",
	ShiftLeft: "⇧",
	ShiftRight: "⇧",
	Alt: "⌥",
	AltLeft: "⌥",
	AltRight: "⌥",
	Control: "Ctrl",
	ControlLeft: "Ctrl",
	ControlRight: "Ctrl",
	ControlOrMeta: "Ctrl",
	Enter: "↵ Enter",
	NumpadEnter: "↵ Enter",
	Tab: "⇥ Tab",
	Escape: "⎋ Esc",
	Backspace: "⌫",
	Delete: "⌦ Del",
	Space: "Space",
	" ": "Space",
	ArrowUp: "↑",
	ArrowDown: "↓",
	ArrowLeft: "←",
	ArrowRight: "→",
	PageUp: "PgUp",
	PageDown: "PgDn",
	Home: "Home",
	End: "End",
	Insert: "Ins",
	CapsLock: "⇪ Caps",
	Minus: "-",
	Equal: "=",
	BracketLeft: "[",
	BracketRight: "]",
	Backslash: "\\",
	Semicolon: ";",
	Quote: "'",
	Comma: ",",
	Period: ".",
	Slash: "/",
	Backquote: "`",
	NumpadAdd: "+",
	NumpadSubtract: "-",
	NumpadMultiply: "*",
	NumpadDivide: "/",
	NumpadDecimal: ".",
};

/**
 * Splits a Playwright key chord like `"Meta+Shift+K"` or `"Control++"` into
 * its individual key tokens, preserving `"+"` when pressed as a key itself.
 */
export function splitKeyChord(key: string): string[] {
	const tokens: string[] = [];
	let current = "";
	for (const char of key) {
		if (char === "+" && current) {
			tokens.push(current);
			current = "";
		} else {
			current += char;
		}
	}
	if (current) {
		tokens.push(current);
	}
	return tokens;
}

/** Formats one token of a key chord into the label printed on its keycap. */
export function formatKeyToken(token: string): string {
	const mapped = KEY_LABELS[token];
	if (mapped) return mapped;
	if (/^Key[A-Z]$/.test(token)) return token.slice(3);
	if (/^(?:Digit|Numpad)[0-9]$/.test(token)) return token.slice(-1);
	if (/^[a-z]$/.test(token)) return token.toUpperCase();
	return token;
}

/**
 * Turns a recorded key or chord into one keycap label per pressed key, e.g.
 * `"Meta+K"` -> `["⌘", "K"]`, `"Enter"` -> `["↵ Enter"]`.
 */
export function formatKeyCaps(key: string): string[] {
	return splitKeyChord(key).map(formatKeyToken);
}

/**
 * Formats a recorded key or chord as a compact single-chip label for prior
 * keys in a fast sequence trail, e.g. `"Meta+K"` -> `"⌘ K"`.
 */
export function formatKeyTrailLabel(key: string): string {
	return formatKeyCaps(key).join(" ");
}
