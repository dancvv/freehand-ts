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
}): EnterAction {
	if (options.key !== "Enter" || options.shiftKey || options.altKey || options.composing) {
		return "none";
	}
	if (!options.running) {
		return "send";
	}
	return options.ctrlKey || options.metaKey ? "steer" : "queue";
}

export type GlobalShortcutAction =
	| "none"
	| "jump"
	| "terminal"
	| "files"
	| "pick-project"
	| "new-session"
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
	readonly steerLabel: string;
	readonly steerTitle: string;
	readonly stopLabel: string;
	readonly stopTitle: string;
	readonly shortcutParts: readonly (readonly [string, string])[];
	readonly placeholder: string;
	readonly jumpShortcut: string;
	readonly terminalShortcut: string;
}

export function composerHints(options: {
	readonly running: boolean;
	readonly externalLocked: boolean;
	readonly preSession?: boolean;
	readonly scheme: KeymapScheme;
	readonly mac: boolean;
}): ComposerKeyHints {
	const mod = options.mac ? "⌘" : "Ctrl+";
	const jumpShortcut = options.scheme === "orca" ? `${mod}J` : `${mod}K`;
	const terminalShortcut = options.scheme === "orca" ? "" : `${mod}J`;
	if (options.preSession) {
		return {
			sendLabel: "Start conversation",
			sendTitle: "Start conversation (Enter)",
			steerLabel: "Steer now",
			steerTitle: `Steer at safe boundary (${mod}Enter)`,
			stopLabel: "Stop",
			stopTitle: "Stop turn (Esc)",
			shortcutParts: [
				["Enter", "start"],
				["Shift Enter", "new line"],
			],
			placeholder: "Ask anything to start…",
			jumpShortcut,
			terminalShortcut,
		};
	}
	if (!options.running) {
		const sendLabel = options.externalLocked ? "Save as draft" : "Send";
		return {
			sendLabel,
			sendTitle: `${sendLabel} (Enter)`,
			steerLabel: "Steer now",
			steerTitle: `Steer at safe boundary (${mod}Enter)`,
			stopLabel: "Stop",
			stopTitle: "Stop turn (Esc)",
			shortcutParts: [
				["Enter", options.externalLocked ? "save draft" : "send"],
				["Shift Enter", "new line"],
			],
			placeholder: options.externalLocked
				? "Session is running externally. Write a local draft…"
				: "Message FreeHandTS, or quote a reply…",
			jumpShortcut,
			terminalShortcut,
		};
	}
	return {
		sendLabel: "Queue next",
		sendTitle: "Queue next turn (Enter)",
		steerLabel: "Steer now",
		steerTitle: `Steer at safe boundary (${mod}Enter)`,
		stopLabel: "Stop",
		stopTitle: "Stop turn (Esc)",
		shortcutParts: [
			["Enter", "queue next"],
			[`${mod}Enter`, "steer now"],
			["Shift Enter", "new line"],
			["Esc", "stop"],
		],
		placeholder: "Queue a follow-up without interrupting the current task…",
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
