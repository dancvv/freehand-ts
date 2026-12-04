export type KeymapScheme = "freehand" | "orca";

export const KEYMAP_STORAGE_KEY = "freehand.keymap";

export function loadKeymapScheme(storage: Pick<Storage, "getItem"> | null = safeStorage()): KeymapScheme {
	try {
		return storage?.getItem(KEYMAP_STORAGE_KEY) === "orca" ? "orca" : "freehand";
	} catch {
		return "freehand";
	}
}

export function saveKeymapScheme(scheme: KeymapScheme, storage: Pick<Storage, "setItem"> | null = safeStorage()): void {
	try {
		storage?.setItem(KEYMAP_STORAGE_KEY, scheme);
	} catch {
		// Ignore storage quota / privacy mode failures.
	}
}

export type EnterAction = "none" | "send" | "steer" | "queue";

export function resolvePromptEnter(options: {
	readonly key: string;
	readonly shiftKey: boolean;
	readonly ctrlKey: boolean;
	readonly metaKey: boolean;
	readonly altKey: boolean;
	readonly composing: boolean;
	readonly running: boolean;
	readonly scheme: KeymapScheme;
}): EnterAction {
	if (options.key !== "Enter" || options.shiftKey || options.altKey || options.composing) {
		return "none";
	}
	if (!options.running) {
		return "send";
	}
	const modified = options.ctrlKey || options.metaKey;
	if (options.scheme === "orca") {
		return modified ? "steer" : "queue";
	}
	return modified ? "queue" : "steer";
}

export type GlobalShortcutAction =
	| "none"
	| "jump"
	| "terminal"
	| "files"
	| "pick-project"
	| "new-session"
	| "new-window"
	| "close-tab"
	| "tab-prev"
	| "tab-next"
	| "tab-mru"
	| "quote-selection";

export function resolveGlobalShortcut(options: {
	readonly key: string;
	readonly code: string;
	readonly ctrlKey: boolean;
	readonly metaKey: boolean;
	readonly shiftKey: boolean;
	readonly altKey: boolean;
	readonly scheme: KeymapScheme;
}): GlobalShortcutAction {
	if (options.altKey) return "none";
	const key = options.key.toLowerCase();
	if (options.ctrlKey && !options.metaKey && !options.shiftKey && key === "tab") {
		return "tab-mru";
	}
	const primary = options.ctrlKey || options.metaKey;
	if (!primary) return "none";
	if (options.shiftKey) {
		if (options.code === "BracketLeft") return "tab-prev";
		if (options.code === "BracketRight") return "tab-next";
		if (key === "n") return "new-window";
		if (key === "q") return "quote-selection";
		return "none";
	}
	switch (key) {
		case "o":
			return "pick-project";
		case "n":
			return "new-session";
		case "p":
			return "files";
		case "w":
			return "close-tab";
		case "k":
			return "jump";
		case "j":
			return options.scheme === "orca" ? "jump" : "terminal";
		default:
			return "none";
	}
}

export interface ComposerKeyHints {
	readonly sendLabel: string;
	readonly sendTitle: string;
	readonly queueLabel: string;
	readonly queueTitle: string;
	readonly shortcutParts: readonly (readonly [string, string])[];
	readonly placeholder: string;
	readonly jumpShortcut: string;
	readonly terminalShortcut: string;
}

export function composerHints(options: {
	readonly running: boolean;
	readonly externalLocked: boolean;
	readonly scheme: KeymapScheme;
	readonly mac: boolean;
}): ComposerKeyHints {
	const mod = options.mac ? "⌘" : "Ctrl+";
	const jumpShortcut = options.scheme === "orca" ? `${mod}J` : `${mod}K`;
	const terminalShortcut = options.scheme === "orca" ? "" : `${mod}J`;
	if (!options.running) {
		const sendLabel = options.externalLocked ? "Save as draft" : "Send";
		return {
			sendLabel,
			sendTitle: `${sendLabel} (Enter)`,
			queueLabel: "Queue next",
			queueTitle: `Queue next turn (${mod}Enter)`,
			shortcutParts: [
				["Enter", options.externalLocked ? "save draft" : "send"],
				["Shift Enter", "new line"],
			],
			placeholder: options.externalLocked
				? "Session is running externally. Write a local draft…"
				: "Message FreeHand TS, or quote a reply…",
			jumpShortcut,
			terminalShortcut,
		};
	}
	const steerKey = options.scheme === "orca" ? `${mod}Enter` : "Enter";
	const queueKey = options.scheme === "orca" ? "Enter" : `${mod}Enter`;
	return {
		sendLabel: "Add to turn",
		sendTitle: `Add to current turn (${steerKey})`,
		queueLabel: "Queue next",
		queueTitle: `Queue for next turn (${queueKey})`,
		shortcutParts: options.scheme === "orca"
			? [
					["Enter", "queue next"],
					[`${mod}Enter`, "add to turn"],
					["Shift Enter", "new line"],
					["Esc", "stop"],
				]
			: [
					["Enter", "add to turn"],
					[`${mod}Enter`, "queue next"],
					["Shift Enter", "new line"],
					["Esc", "stop"],
				],
		placeholder: "Add a follow-up to this turn or queue the next turn…",
		jumpShortcut,
		terminalShortcut,
	};
}

function safeStorage(): Storage | null {
	try {
		return typeof localStorage !== "undefined" ? localStorage : null;
	} catch {
		return null;
	}
}
