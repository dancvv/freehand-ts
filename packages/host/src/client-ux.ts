export const CORE_ORDER = [
	"new",
	"resume",
	"model",
	"diff",
	"files",
	"rewind",
	"tools",
	"settings",
] as const;

export type CoreId = (typeof CORE_ORDER)[number];

export type CommandId =
	| CoreId
	| "help"
	| "queue"
	| "steer"
	| "promote"
	| "quote"
	| "instructions"
	| "context";

export type SlashSelectionMode = "open" | "insertWithSpace";

export type SlashSpec<I extends CommandId = CommandId> = Readonly<{
	id: I;
	cmd: `/${I}`;
	aliases: readonly `/${string}`[];
	description: string;
	selection: SlashSelectionMode;
}>;

export type Catalog = { readonly [I in CommandId]: SlashSpec<I> };

export const CLIENT_COMMAND_CATALOG = {
	new: {
		id: "new",
		cmd: "/new",
		aliases: ["/clear"],
		description: "Start a fresh conversation in this folder",
		selection: "open",
	},
	resume: {
		id: "resume",
		cmd: "/resume",
		aliases: [],
		description: "Switch to another conversation",
		selection: "open",
	},
	model: {
		id: "model",
		cmd: "/model",
		aliases: [],
		description: "Switch model or reasoning effort",
		selection: "open",
	},
	diff: {
		id: "diff",
		cmd: "/diff",
		aliases: [],
		description: "Review file changes in this session",
		selection: "open",
	},
	files: {
		id: "files",
		cmd: "/files",
		aliases: [],
		description: "Browse project files",
		selection: "open",
	},
	rewind: {
		id: "rewind",
		cmd: "/rewind",
		aliases: [],
		description: "Backtrack or branch from an earlier turn",
		selection: "open",
	},
	tools: {
		id: "tools",
		cmd: "/tools",
		aliases: [],
		description: "Choose how tool calls appear in chat",
		selection: "open",
	},
	settings: {
		id: "settings",
		cmd: "/settings",
		aliases: [],
		description: "Theme, model connection, and workspace setup",
		selection: "open",
	},
	help: {
		id: "help",
		cmd: "/help",
		aliases: [],
		description: "Commands and keyboard shortcuts",
		selection: "open",
	},
	queue: {
		id: "queue",
		cmd: "/queue",
		aliases: [],
		description: "Inspect queue or queue a message for next turn",
		selection: "insertWithSpace",
	},
	steer: {
		id: "steer",
		cmd: "/steer",
		aliases: [],
		description: "Add a follow-up to the running turn",
		selection: "insertWithSpace",
	},
	promote: {
		id: "promote",
		cmd: "/promote",
		aliases: [],
		description: "Move the oldest next-turn message to this turn",
		selection: "open",
	},
	quote: {
		id: "quote",
		cmd: "/quote",
		aliases: [],
		description: "Quote a past message into your draft",
		selection: "open",
	},
	instructions: {
		id: "instructions",
		cmd: "/instructions",
		aliases: [],
		description: "Inspect or edit project instructions",
		selection: "open",
	},
	context: {
		id: "context",
		cmd: "/context",
		aliases: [],
		description: "Inspect model context or transcript",
		selection: "open",
	},
} as const satisfies Catalog;

export const CORE_SLASH_COMMANDS: readonly SlashSpec<CoreId>[] = CORE_ORDER.map(
	(id) => CLIENT_COMMAND_CATALOG[id],
);

export const EXTRA_SHARED_COMMANDS: readonly SlashSpec[] = [
	CLIENT_COMMAND_CATALOG.quote,
	CLIENT_COMMAND_CATALOG.instructions,
	CLIENT_COMMAND_CATALOG.context,
	CLIENT_COMMAND_CATALOG.queue,
	CLIENT_COMMAND_CATALOG.steer,
	CLIENT_COMMAND_CATALOG.promote,
	CLIENT_COMMAND_CATALOG.help,
];

export type CommandCall<I extends string = CommandId> = Readonly<{
	id: I;
	token: string;
	rawArgs: string;
	argsOffset: number;
}>;

export type CommandResult = "handled" | "retainDraft" | "passToMessage";

const SHARED_TOKEN_MAP: ReadonlyMap<string, CommandId> = (() => {
	const map = new Map<string, CommandId>();
	for (const spec of Object.values(CLIENT_COMMAND_CATALOG)) {
		map.set(spec.cmd, spec.id);
		for (const alias of spec.aliases) {
			map.set(alias, spec.id);
		}
	}
	return map;
})();

/**
 * Parse a leading slash command token while preserving argument text and exact UTF-16 offset.
 * Literal filesystem paths such as `/tmp/foo` or `/Users/a/b` return null because the token contains `/`.
 */
export function parseSlashInput(input: string): {
	readonly token: string;
	readonly rawArgs: string;
	readonly argsOffset: number;
} | null {
	const match = /^(\s*)(\/[^\s]+)(?:([ \t]+)([\s\S]*))?$/.exec(input);
	if (!match) return null;
	const leading = match[1] ?? "";
	const token = match[2] ?? "";
	// Paths like /usr/bin/env or /foo/bar are literal paths, not slash commands.
	if (token.indexOf("/", 1) !== -1) return null;
	if (!/^\/[A-Za-z][A-Za-z0-9_-]*$/.test(token)) return null;
	const sep = match[3] ?? "";
	const rawArgs = match[4] ?? "";
	const argsOffset = leading.length + token.length + sep.length;
	return { token: token.toLowerCase(), rawArgs, argsOffset };
}

export function resolveSharedSlashCall(input: string): CommandCall<CommandId> | null {
	const parsed = parseSlashInput(input);
	if (!parsed) return null;
	const id = SHARED_TOKEN_MAP.get(parsed.token);
	if (!id) return null;
	return {
		id,
		token: parsed.token,
		rawArgs: parsed.rawArgs,
		argsOffset: parsed.argsOffset,
	};
}

export const TOOL_MODES = ["show_all", "hide_successful", "hide_all", "zen"] as const;
export type ToolMode = (typeof TOOL_MODES)[number];
export type ToolLabels = Readonly<Record<ToolMode, string>>;

export const TOOL_LABELS: ToolLabels = {
	show_all: "Show all",
	hide_successful: "Hide successful",
	hide_all: "Hide all",
	zen: "Zen (final replies only)",
};

export function parseToolMode(value: string): ToolMode | null {
	const norm = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
	if (norm === "show_all" || norm === "all" || norm === "show") return "show_all";
	if (norm === "hide_successful" || norm === "errors" || norm === "errors_only" || norm === "failed") {
		return "hide_successful";
	}
	if (norm === "hide_all" || norm === "hide" || norm === "none" || norm === "minimal") return "hide_all";
	if (norm === "zen" || norm === "final") return "zen";
	return null;
}

export function nextToolMode(current: ToolMode): ToolMode {
	const idx = TOOL_MODES.indexOf(current);
	return TOOL_MODES[(idx + 1) % TOOL_MODES.length] ?? "show_all";
}

export type Origin = "submit" | "steering" | "next-turn" | "external" | "closed-window";
export type PauseReason = "paused" | "stopped" | "external" | "closed-window";
export type PendingPhase = "idle" | "accepting" | "stopping" | "external";

export type PendingInput = Readonly<{ id: string; origin?: Origin }> & (
	| { readonly state: "queued" | "next" }
	| { readonly state: "draft"; readonly reason?: PauseReason }
	| { readonly state: "started" | "unconfirmed" }
);

export type CommonPendingAction = "edit" | "moveToDraft" | "remove";
export type NextTurnPendingAction = CommonPendingAction | "promote";
export type NeedsCheckPendingAction = "history" | "moveToDraft" | "dismiss";

type PendingRowBase<K extends string, A extends string> = Readonly<{
	id: string;
	kind: K;
	label: string;
	detail: string;
	actions: readonly A[];
}>;

export type PendingRow =
	| PendingRowBase<"thisTurn", CommonPendingAction>
	| PendingRowBase<"nextTurn", NextTurnPendingAction>
	| PendingRowBase<"paused", CommonPendingAction>
	| (PendingRowBase<"needsCheck", NeedsCheckPendingAction> & { readonly delivery: "started" | "unconfirmed" });

export function isEditablePendingState(state: PendingInput["state"]): boolean {
	return state === "queued" || state === "next" || state === "draft";
}

export function projectPendingItem(item: PendingInput, phase: PendingPhase): PendingRow {
	const canMutateActive = phase === "accepting";
	const canMutateDraft = phase !== "stopping";

	switch (item.state) {
		case "queued":
			return {
				id: item.id,
				kind: "thisTurn",
				label: "This turn",
				detail: "Waiting to send before the next step",
				actions: canMutateActive ? ["edit", "moveToDraft", "remove"] : [],
			};
		case "next":
			return {
				id: item.id,
				kind: "nextTurn",
				label: "Next turn",
				detail: "Runs after this turn finishes",
				actions: canMutateActive ? ["promote", "edit", "moveToDraft", "remove"] : [],
			};
		case "draft": {
			const detail =
				item.reason === "external" || item.origin === "external"
					? "Saved while another client ran this session"
					: item.reason === "closed-window" || item.origin === "closed-window"
						? "Saved from a closed window"
						: item.reason === "paused"
							? "Paused after a failed turn"
							: item.reason === "stopped"
								? item.origin === "next-turn"
									? "Not sent · queued for next turn before stop"
									: "Paused when the turn stopped"
								: "Saved unsent draft";
			return {
				id: item.id,
				kind: "paused",
				label: "Paused",
				detail,
				actions: canMutateDraft ? ["edit", "moveToDraft", "remove"] : [],
			};
		}
		case "started":
			return {
				id: item.id,
				kind: "needsCheck",
				label: "Needs check",
				detail: "Started before exit; completion unknown",
				delivery: "started",
				actions: phase === "stopping" ? ["history"] : ["history", "moveToDraft", "dismiss"],
			};
		case "unconfirmed":
			return {
				id: item.id,
				kind: "needsCheck",
				label: "Needs check",
				detail: "Steering delivery unknown; check transcript before resending",
				delivery: "unconfirmed",
				actions: phase === "stopping" ? ["history"] : ["history", "moveToDraft", "dismiss"],
			};
	}
}

export function formatQueueHeaderHint(options: {
	readonly count: number;
	readonly active: boolean;
	readonly hasResumable: boolean;
	readonly hasNeedsCheck: boolean;
	readonly enterAction: "queue" | "steer";
	readonly mac: boolean;
}): string {
	const mod = options.mac ? "⌘" : "Ctrl+";
	if (options.active) {
		const keys =
			options.enterAction === "queue"
				? `Enter queues next turn · ${mod}Enter adds to this turn`
				: `Enter adds to this turn · ${mod}Enter queues next turn`;
		return `${options.count} pending · ${keys}`;
	}
	if (options.hasNeedsCheck && !options.hasResumable) {
		return "Check transcript before resending recovered messages";
	}
	return "Paused follow-up messages";
}
