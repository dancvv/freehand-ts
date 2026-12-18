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
	return options.ctrlKey || options.metaKey ? "queue" : "steer";
}

export interface ListContinuationEdit {
	readonly start: number;
	readonly end: number;
	readonly text: string;
}

export function continueComposerList(text: string, at: number): ListContinuationEdit | null {
	if (!Number.isInteger(at) || at < 0 || at > text.length) return null;
	const start = text.lastIndexOf("\n", at - 1) + 1;
	const nextNewline = text.indexOf("\n", at);
	const end = nextNewline < 0 ? text.length : nextNewline;
	const line = text.slice(start, end);
	const taskMatch = /^(\s*)([-*+])( +)\[[ xX]\]( +)/.exec(line);
	if (taskMatch) {
		const prefixLen = taskMatch[0].length;
		if (at < start + prefixLen) return null;
		if (!line.slice(prefixLen).trim()) {
			return { start, end: start + prefixLen, text: "" };
		}
		return {
			start: at,
			end: at,
			text: `\n${taskMatch[1]}${taskMatch[2]}${taskMatch[3]}[ ]${taskMatch[4]}`,
		};
	}
	const listMatch = /^(\s*)(?:(\d{1,9})([.)])|([-*+•]))( +)/.exec(line);
	if (!listMatch) return null;
	const prefixLen = listMatch[0].length;
	if (at < start + prefixLen) return null;
	if (!line.slice(prefixLen).trim()) {
		return { start, end: start + prefixLen, text: "" };
	}
	const marker =
		listMatch[2] !== undefined
			? `${Math.min(999_999_999, Number(listMatch[2]) + 1)}${listMatch[3]}`
			: listMatch[4]!;
	return {
		start: at,
		end: at,
		text: `\n${listMatch[1]}${marker}${listMatch[5]}`,
	};
}

export function revealComposerLastLine(
	input: Pick<HTMLTextAreaElement, "selectionStart" | "value"> & {
		scrollTop: number;
		readonly scrollHeight: number;
	},
): void {
	if (input.selectionStart === input.value.length) {
		input.scrollTop = input.scrollHeight;
	}
}

export function applyComposerShiftEnterList(input: HTMLTextAreaElement): boolean {
	if (input.readOnly || input.disabled || input.selectionStart !== input.selectionEnd) {
		return false;
	}
	const next = continueComposerList(input.value, input.selectionStart);
	if (!next) return false;
	input.setSelectionRange(next.start, next.end);
	let appliedWithCommand = false;
	if (typeof document !== "undefined" && typeof document.execCommand === "function") {
		try {
			appliedWithCommand = document.execCommand(next.text ? "insertText" : "delete", false, next.text);
		} catch {
			appliedWithCommand = false;
		}
	}
	if (!appliedWithCommand) {
		input.setRangeText(next.text, next.start, next.end, "end");
		if (typeof InputEvent === "function") {
			input.dispatchEvent(
				new InputEvent("input", {
					bubbles: true,
					inputType: next.text ? "insertText" : "deleteContentBackward",
					data: next.text || null,
				}),
			);
		} else if (typeof Event === "function") {
			input.dispatchEvent(new Event("input", { bubbles: true }));
		}
	}
	revealComposerLastLine(input);
	return true;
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
			steerLabel: "Queue next",
			steerTitle: `Queue next turn (${mod}Enter)`,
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
			steerLabel: "Queue next",
			steerTitle: `Queue next turn (${mod}Enter)`,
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
		sendLabel: "Steer",
		sendTitle: "Steer (Enter)",
		steerLabel: "Queue next",
		steerTitle: `Queue next turn (${mod}Enter)`,
		stopLabel: "Stop",
		stopTitle: "Stop turn (Esc)",
		shortcutParts: [
			["Enter", "steer"],
			[`${mod}Enter`, "queue next"],
			["Shift Enter", "new line"],
			["Esc", "stop"],
		],
		placeholder: "Steer the active turn, or queue a follow-up…",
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
