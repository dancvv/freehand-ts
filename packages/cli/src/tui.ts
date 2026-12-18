import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { ReadStream, WriteStream } from "node:tty";
import {
	AuthStore,
	CancelledError,
	CLOUD_PRESETS,
	cloudConnection,
	connectionApiKey,
	COPILOT_CONNECTION,
	copilotAvailable,
	copilotExistingStatus,
	copilotInstallHint,
	copilotLogin,
	copilotLogout,
	copilotStorageNotice,
	CORE_VERSION,
	DEFAULT_CONFIG,
	getProvider,
	isCloudService,
	isJsonObject,
	isProviderName,
	loginWithChatGpt,
	logoutChatGpt,
	parseAgentConfig,
	resolveConnectionCredentials,
	SessionBusyError,
	validateCredentialTarget,
	type MutableJsonObject,
	type ProviderName,
	type JsonObject,
	type ReasoningEffort,
} from "@freehandts/core";
import {
	applyProfileToTopLevel,
	allSessions,
	autoTitleSession,
	autoTitlesEnabled,
	configuredMcpServers,
	CONTEXT_WINDOWS,
	credentialsProblem,
	DEFAULT_SESSION_MODEL,
	defaultModelForProvider,
	discoverSkills,
	discoverSlashCommands,
	effortLabel,
	effortsText,
	expandSlashCommand,
	findSession,
	fitEffort,
	folderTrust,
	gatewayRoute,
	gatewaySetting,
	loadSettings,
	LOGIN_SERVICES,
	lookupModelMetadata,
	modelChanges,
	modelEfforts,
	normalizeEffortInput,
	planActivateConnection,
	planSaveLoginConnection,
	planSwitchProviderProfile,
	readModelsCache,
	readSessionConfig,
	readSettings,
	refreshModelsCache,
	savedModelsForConfig,
	saveSetting,
	SERVICES,
	sessionMatchesActiveConnection,
	sessionsForCwd,
	setFolderTrust,
	setSessionTitle,
	SnapshotConflict,
	SnapshotError,
	SnapshotStalePreviewError,
	trashSession,
	type LoginConnectionTarget,
	type SwitchProviderTarget,
	withSettingsLock,
	writeSessionConfig,
	writeSettings,
} from "@freehandts/host";
import {
	CLIENT_COMMAND_CATALOG,
	CORE_SLASH_COMMANDS,
	parseToolMode,
	projectPendingItem,
	TOOL_LABELS,
} from "@freehandts/host/client-ux";
import { HistoryActionError, type FreehandSession, type SessionEvent } from "@freehandts/sdk";
import {
	barWidth,
	cellsToAnsi,
	ContextSlam,
	renderFooterCells,
	renderSlamStage,
	type BarKind,
	type MeterPalette,
} from "./meter.js";
import {
	copyToClipboard,
	openTranscriptEditor,
	TerminalPrompt,
	terminalText,
	type MenuCandidate,
	type OverlayPickerItem,
} from "./terminal.js";
import {
	hasPlainRef,
	plainDraft,
	projectCompletions,
	sliceDraft,
	TerminalImages,
	type DraftInput,
	type PlainRefSpan,
	type PromptMessage,
} from "./terminal-input.js";
import { runQuoteBrowser, type QuoteSelection } from "./tui-quote.js";
import { readSelectableSessionEntries } from "./tui-select.js";
import {
	renderActivityLines,
	renderAssistantReply,
	renderColoredDiff,
	renderReasoningBlock,
	renderStatusFooter,
	renderToolEndStyled,
	renderToolStartStyled,
	renderTurnReceipt,
	renderUserTurn,
	THREAD_BRANCH,
} from "./tui-render.js";
import {
	formatShortPath,
	probeTerminalTheme,
	renderBrandBanner,
	styleText,
	TUI_PALETTES,
	type TuiPalette,
} from "./tui-style.js";
import {
	extractToolCommand,
	extractToolDescription,
	extractToolTimeout,
	formatCollapsedToolsSummary,
	formatExpandedToolsDump,
	readSessionToolExecutions,
	type ActiveToolExecution,
} from "./tui-tools.js";
import { runUserShell } from "./user-shell.js";
import {
	editWorkspaceInstructionRule,
	formatInstructionsSummary,
	resolveSessionWorkspace,
	runFilesBrowser,
	safeInlineText,
} from "./workbench.js";

const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const CLEAR_LINE = "\x1b[2K\r";

export class DifferentialRegion {
	private prevLines: string[] = [];
	private readonly out: Writable;
	private readonly isTty: boolean;

	public constructor(out: Writable, isTty: boolean) {
		this.out = out;
		this.isTty = isTty;
	}

	public update(nextLines: readonly string[]): void {
		if (!this.isTty) return;
		if (
			nextLines.length === this.prevLines.length &&
			nextLines.every((line, idx) => line === this.prevLines[idx])
		) {
			return;
		}

		let buf = SYNC_BEGIN;
		if (this.prevLines.length > 0) {
			buf += `\x1b[${this.prevLines.length}A\r`;
		}
		const total = Math.max(this.prevLines.length, nextLines.length);
		for (let i = 0; i < total; i += 1) {
			const next = nextLines[i];
			if (next !== undefined) {
				if (next !== this.prevLines[i]) {
					buf += `${CLEAR_LINE}${next}`;
				}
				if (i < nextLines.length - 1) {
					buf += "\n";
				}
			} else {
				buf += `${CLEAR_LINE}\n`;
			}
		}
		if (this.prevLines.length > nextLines.length) {
			const extra = this.prevLines.length - nextLines.length;
			buf += `\x1b[${extra}A\r`;
		}
		buf += `\n${SYNC_END}`;
		if (nextLines.length === 0 && this.prevLines.length > 0) {
			buf = `${SYNC_BEGIN}\x1b[${this.prevLines.length}A` + `${CLEAR_LINE}\n`.repeat(this.prevLines.length) + `\x1b[${this.prevLines.length}A${SYNC_END}`;
		}
		this.out.write(buf);
		this.prevLines = [...nextLines];
	}

	public clear(): void {
		if (!this.isTty || this.prevLines.length === 0) {
			this.prevLines = [];
			return;
		}
		let buf = `${SYNC_BEGIN}\x1b[${this.prevLines.length}A\r`;
		for (let i = 0; i < this.prevLines.length; i += 1) {
			buf += CLEAR_LINE;
			if (i < this.prevLines.length - 1) buf += "\n";
		}
		if (this.prevLines.length > 1) {
			buf += `\x1b[${this.prevLines.length - 1}A\r`;
		}
		buf += SYNC_END;
		this.out.write(buf);
		this.prevLines = [];
	}

	public printAbove(line: string, currentFooter?: readonly string[]): void {
		this.clear();
		this.out.write(`${line}\n`);
		if (currentFooter && currentFooter.length > 0) {
			this.update(currentFooter);
		}
	}
}

interface SlashSpec {
	readonly cmd: string;
	readonly description: string;
	readonly group: "Core" | "Model" | "Workspace" | "Conversation" | "Session" | "Setup";
	readonly autoSubmit?: boolean;
}

const SLASH_SPECS: readonly SlashSpec[] = [
	...CORE_SLASH_COMMANDS.map((spec): SlashSpec => ({
		cmd: spec.cmd,
		description:
			spec.id === "model"
				? `${spec.description} (Alt+P)`
				: spec.id === "rewind"
					? `${spec.description} (Esc Esc)`
					: spec.description,
		group: "Core",
		autoSubmit: spec.selection === "open",
	})),
	{ cmd: "/effort", description: "reasoning effort: low, medium, high, xhigh, max", group: "Model", autoSubmit: true },
	{ cmd: "/thinking", description: "show or hide reasoning summaries", group: "Model", autoSubmit: true },
	{ cmd: "/quote", description: `${CLIENT_COMMAND_CATALOG.quote.description} (Alt+Q)`, group: "Workspace", autoSubmit: true },
	{ cmd: "/instructions", description: CLIENT_COMMAND_CATALOG.instructions.description, group: "Workspace", autoSubmit: true },
	{ cmd: "/undo", description: "restore files from previous turn checkpoint", group: "Conversation", autoSubmit: true },
	{ cmd: "/copy", description: "copy reply, code, or mouse-select text (/copy select, Alt+S)", group: "Conversation", autoSubmit: true },
	{ cmd: "/fork", description: "branch conversation into a new session", group: "Conversation", autoSubmit: true },
	{ cmd: "/rename", description: "set a title for this conversation", group: "Session", autoSubmit: false },
	{ cmd: "/context", description: "open native transcript.json in $EDITOR", group: "Conversation", autoSubmit: true },
	{ cmd: "/export", description: "export conversation as Markdown or .html", group: "Conversation", autoSubmit: false },
	{ cmd: "/history", description: "show current conversation transcript", group: "Conversation", autoSubmit: true },
	{ cmd: "/sessions", description: "list saved conversations (--all for every folder)", group: "Session", autoSubmit: true },
	{ cmd: "/status", description: "model, credentials, context, and cost", group: "Session", autoSubmit: true },
	{ cmd: "/usage", description: "show token and cost usage for this session", group: "Session", autoSubmit: true },
	{ cmd: "/queue", description: CLIENT_COMMAND_CATALOG.queue.description, group: "Session", autoSubmit: true },
	{ cmd: "/steer", description: CLIENT_COMMAND_CATALOG.steer.description, group: "Session", autoSubmit: false },
	{ cmd: "/promote", description: CLIENT_COMMAND_CATALOG.promote.description, group: "Session", autoSubmit: true },
	{ cmd: "/retract", description: "take back or drop a pending message (Alt+Up)", group: "Session", autoSubmit: true },
	{ cmd: "/cancel", description: "stop the running turn (Esc)", group: "Session", autoSubmit: true },
	{ cmd: "/login", description: "connect ChatGPT, Copilot, or save an API key", group: "Setup", autoSubmit: true },
	{ cmd: "/logout", description: "sign out or remove saved credentials", group: "Setup", autoSubmit: true },
	{ cmd: "/theme", description: "switch dark, light, or auto terminal theme", group: "Setup", autoSubmit: true },
	{ cmd: "/skills", description: "list skills visible in this folder", group: "Setup", autoSubmit: true },
	{ cmd: "/mcp", description: "list configured MCP servers", group: "Setup", autoSubmit: true },
	{ cmd: "/help", description: CLIENT_COMMAND_CATALOG.help.description, group: "Setup", autoSubmit: true },
	{ cmd: "/quit", description: "exit FreeHandTS (Ctrl+D)", group: "Session", autoSubmit: true },
];

const TUI_UI_COMMAND_NAMES: ReadonlySet<string> = new Set(SLASH_SPECS.map((spec) => spec.cmd));

const SLASH_ALIASES: Readonly<Record<string, string>> = {
	"/exit": "/quit",
	"/clear": "/new",
	"/branch": "/fork",
};

function formatCompactTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
	return String(n);
}

function levenshtein(a: string, b: string): number {
	const m = a.length;
	const n = b.length;
	const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
	for (let i = 1; i <= m; i += 1) {
		let prev = dp[0]!;
		dp[0] = i;
		for (let j = 1; j <= n; j += 1) {
			const tmp = dp[j]!;
			dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!);
			prev = tmp;
		}
	}
	return dp[n]!;
}

function closestCommand(input: string, candidates: readonly string[]): string | null {
	let best: string | null = null;
	let bestDist = 3;
	for (const candidate of candidates) {
		const d = levenshtein(input, candidate);
		if (d < bestDist) {
			bestDist = d;
			best = candidate;
		}
	}
	return best;
}

function readAssistantReplies(sessionDir: string): string[] {
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	if (!existsSync(journalPath)) return [];
	const replies: string[] = [];
	for (const line of readFileSync(journalPath, "utf8").split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const parsed: unknown = JSON.parse(line);
			if (isJsonObject(parsed) && parsed["kind"] === "assistant" && typeof parsed["text"] === "string" && parsed["text"].trim()) {
				replies.push(parsed["text"]);
			}
		} catch {}
	}
	return replies;
}

function extractLastCodeBlock(markdown: string): string | null {
	const matches = [...markdown.matchAll(/```[^\n]*\n([\s\S]*?)```/g)];
	const last = matches.at(-1);
	return last?.[1]?.replace(/\n$/, "") ?? null;
}

interface ExtractedCodeBlock {
	readonly lang: string;
	readonly code: string;
	readonly replyIndex: number;
}

function extractAllCodeBlocks(replies: readonly string[]): ExtractedCodeBlock[] {
	const blocks: ExtractedCodeBlock[] = [];
	for (let i = replies.length - 1; i >= 0; i -= 1) {
		const md = replies[i]!;
		const matches = [...md.matchAll(/```([^\n]*)\n([\s\S]*?)```/g)].reverse();
		for (const m of matches) {
			const code = (m[2] ?? "").replace(/\n$/, "");
			if (!code.trim()) continue;
			blocks.push({ lang: (m[1] ?? "").trim() || "code", code, replyIndex: i + 1 });
		}
	}
	return blocks;
}

type ToolVisibilityMode = "show_all" | "hide_successful" | "hide_all" | "zen";

function parseToolVisibility(raw: unknown): ToolVisibilityMode {
	if (raw === "hide_successful" || raw === "hide_all" || raw === "zen") return raw;
	return "show_all";
}

function sessionEffortDisplay(session: FreehandSession): string {
	const cfg = session.agent.cfg;
	const offered = modelEfforts({ provider: cfg.provider, api_base: cfg.api_base, model: cfg.model }, cfg.model, session.homeDir);
	return offered.length > 0 ? effortLabel(cfg.reasoning_effort, offered) : "";
}

function buildFooterLine(
	session: FreehandSession,
	columns: number,
	palette: TuiPalette,
	barKind: BarKind,
	rightHint: string,
): string {
	const snap = session.statusSnapshot();
	const effortText = sessionEffortDisplay(session);
	const left = `  ${terminalText(snap.model)}${effortText ? ` · ${effortText}` : ""} · in ${formatCompactTokens(snap.inputTokens)} · out ${formatCompactTokens(snap.outputTokens)}`;
	const rightCost = snap.costKnown
		? ` · $${snap.costUsd.toFixed(snap.costUsd >= 0.01 ? 2 : 4)}`
		: " · cost unknown";
	const bw = barWidth(columns, barKind);
	if (bw > 0 && columns >= left.length + rightCost.length + bw + 14 && snap.contextWindow && snap.lastContextTokens > 0) {
		const share = Math.min(1, snap.lastContextTokens / snap.contextWindow);
		const barAnsi = cellsToAnsi(renderFooterCells(share, bw, palette as MeterPalette, barKind));
		return renderStatusFooter(left, barAnsi, rightCost, rightHint, palette, columns);
	}
	const ctxPart = snap.lastContextTokens > 0 ? ` · context ${formatCompactTokens(snap.lastContextTokens)}` : "";
	return renderStatusFooter(`${left}${ctxPart}`, null, rightCost, rightHint, palette, columns);
}

export function availableModelItems(session: FreehandSession): OverlayPickerItem[] {
	const current = session.agent.cfg.model;
	const cache = readModelsCache(session.homeDir);
	const cachedModels = isJsonObject(cache["models"]) ? cache["models"] : {};
	const detailForSlug = (slug: string): string => {
		const info = isJsonObject(cachedModels[slug]) ? cachedModels[slug] : null;
		const cw = info && typeof info["context_window"] === "number"
			? `${formatCompactTokens(info["context_window"])} ctx`
			: CONTEXT_WINDOWS[slug]
				? `${formatCompactTokens(CONTEXT_WINDOWS[slug])} ctx`
				: lookupModelMetadata(slug)?.context_window
					? `${formatCompactTokens(lookupModelMetadata(slug)!.context_window!)} ctx`
					: "";
		const name = info && typeof info["display_name"] === "string" && info["display_name"] !== slug ? info["display_name"] : "";
		return [name, cw].filter(Boolean).join(" · ");
	};
	let savedList: string[] | null = null;
	try {
		savedList = savedModelsForConfig(readSessionConfig(session.sessionDir), session.homeDir);
	} catch {
		savedList = null;
	}
	if (savedList !== null) {
		return savedList.map((slug) => ({
			id: slug,
			label: slug,
			detail: detailForSlug(slug),
			active: slug === current,
		}));
	}

	const seen = new Set<string>();
	const items: OverlayPickerItem[] = [];
	const add = (slug: string, detail: string) => {
		if (!slug || seen.has(slug)) return;
		seen.add(slug);
		items.push({ id: slug, label: slug, detail, active: slug === current });
	};
	const cwText = (slug: string) => {
		const cw = CONTEXT_WINDOWS[slug];
		return cw ? `${formatCompactTokens(cw)} ctx` : "";
	};
	add(current, [session.agent.cfg.provider, cwText(current)].filter(Boolean).join(" · "));

	const settings = loadSettings(session.homeDir);
	const rawConnections = settings["connections"];
	const activeCid = typeof settings["active_connection"] === "string" ? settings["active_connection"] : "";
	if (isJsonObject(rawConnections)) {
		for (const [cid, entry] of Object.entries(rawConnections)) {
			if (!isJsonObject(entry) || !isJsonObject(entry["config"])) continue;
			const cfg = entry["config"];
			const gw = gatewaySetting(cfg);
			const model =
				typeof cfg["model"] === "string" && cfg["model"].trim()
					? cfg["model"].trim()
					: gw
						? DEFAULT_SESSION_MODEL
						: isProviderName(cfg["provider"])
							? (defaultModelForProvider(cfg["provider"]) ?? "")
							: DEFAULT_SESSION_MODEL;
			if (!model) continue;
			const name = typeof entry["name"] === "string" && entry["name"] ? entry["name"] : cid;
			const prov = gw
				? String(gatewayRoute(model, gw)["provider"] ?? "openai-responses")
				: typeof cfg["provider"] === "string"
					? cfg["provider"]
					: "openai-responses";
			items.push({
				id: `conn:${cid}`,
				label: `${model} [${name}]`,
				detail: `${gw ? "gateway" : prov} · saved connection`,
				active: cid === activeCid && model === current && prov === session.agent.cfg.provider,
			});
		}
	}

	for (const [slug, info] of Object.entries(cachedModels)) {
		if (!isJsonObject(info)) continue;
		const cw = typeof info["context_window"] === "number" ? `${formatCompactTokens(info["context_window"])} ctx` : cwText(slug);
		const name = typeof info["display_name"] === "string" && info["display_name"] !== slug ? info["display_name"] : "";
		add(slug, [name, cw].filter(Boolean).join(" · "));
	}
	for (const spec of Object.values(SERVICES)) {
		if (spec.model) {
			add(spec.model, [spec.label, cwText(spec.model)].filter(Boolean).join(" · "));
		}
	}
	for (const [slug, cw] of Object.entries(CONTEXT_WINDOWS)) {
		add(slug, `${formatCompactTokens(cw)} ctx`);
	}
	return items;
}

export type ConnectionApplyPatch =
	| { readonly kind: "activate"; readonly connectionId: string }
	| ({ readonly kind: "service" } & SwitchProviderTarget)
	| ({ readonly kind: "login" } & LoginConnectionTarget);

export async function applyConnectionToSessionAndDefaults(
	session: FreehandSession,
	patch: ConnectionApplyPatch,
): Promise<void> {
	await withSettingsLock(async () => {
		const data = readSettings(session.homeDir);
		const plan =
			patch.kind === "activate"
				? planActivateConnection(data, patch.connectionId)
				: patch.kind === "login"
					? planSaveLoginConnection(data, patch)
					: planSwitchProviderProfile(data, patch);

		await session.editSession(() => {
			const saved: MutableJsonObject = { ...readSessionConfig(session.sessionDir) };
			delete saved["accounts"];
			delete saved["model_defaults"];
			applyProfileToTopLevel(saved, plan.profileConfig);
			const gw = gatewaySetting(saved);
			const rawModel = typeof saved["model"] === "string" && saved["model"].trim() ? saved["model"].trim() : null;
			const provCandidate: ProviderName = isProviderName(saved["provider"]) ? saved["provider"] : "openai-responses";
			const model = rawModel ?? (gw ? DEFAULT_SESSION_MODEL : defaultModelForProvider(provCandidate));
			if (!model) {
				throw new Error("Choose a default model before using this connection.");
			}
			const route = gw ? gatewayRoute(model, gw) : null;
			const provName: ProviderName =
				route && isProviderName(route["provider"])
					? route["provider"]
					: provCandidate;
			const prov = getProvider(provName);
			saved["provider"] = provName;
			saved["model"] = model;
			if (saved["auth"] === undefined) saved["auth"] = "auto";
			if (route) {
				Object.assign(saved, route);
				if (provName === "anthropic" && saved["cache_control_mode"] === undefined) {
					saved["cache_control_mode"] = "blocks";
				}
			}
			if (typeof saved["api_base"] !== "string" || !saved["api_base"]) {
				saved["api_base"] = prov.defaultApiBase;
			}
			saved["api_key_env"] = parseAgentConfig(saved).api_key_env;
			saved["gateway"] = gw;
			saved["connection_id"] = plan.connectionId ?? "current";
			saved["reasoning_effort"] =
				typeof saved["reasoning_effort"] === "string"
					? saved["reasoning_effort"]
					: DEFAULT_CONFIG.reasoning_effort;
			const defaults: MutableJsonObject = {};
			for (const key of ["reasoning_effort", "context_window", "max_output_tokens", "request_extra", "service_tier"]) {
				defaults[key] = saved[key] ?? null;
			}
			if (saved["image_max_bytes"] !== undefined) {
				defaults["image_max_bytes"] = saved["image_max_bytes"];
			}
			saved["model_defaults"] = defaults;
			Object.assign(saved, modelChanges(saved, model, session.homeDir));
			const next = parseAgentConfig(saved);
			validateCredentialTarget(next);
			if (!next.api_base) {
				throw new Error(`Provide an API base for ${provName} in a new session or use a configured gateway.`);
			}
			const offered = modelEfforts(saved, model, session.homeDir);
			const fitted = fitEffort(next.reasoning_effort, offered);
			next.reasoning_effort = fitted;
			saved["reasoning_effort"] = fitted;
			if (next.provider !== session.agent.cfg.provider) {
				session.agent.switchApi(model, next.provider, next);
			} else {
				session.agent.cfg = next;
			}
			writeSessionConfig(session.sessionDir, saved);
		});

		writeSettings(plan.nextSettings, session.homeDir);
	}, session.homeDir);
}

export interface InteractiveTuiOptions {
	readonly session: FreehandSession;
	readonly resumed?: boolean;
	readonly initialMessage?: string;
	readonly input?: Readable;
	readonly output?: Writable;
	readonly onNewSession?: (cwd: string) => FreehandSession;
	readonly onResumeSession?: (sessionDir: string) => FreehandSession;
}

export async function promptFolderTrustIfNeeded(
	cwd: string,
	homeDir: string,
	rl: ReturnType<typeof createInterface>,
	output: Writable,
): Promise<boolean | null> {
	const existing = folderTrust(cwd, homeDir);
	if (existing !== null) return existing;
	output.write(`\nDo you trust the files in ${cwd}? (loads AGENTS.md and project skills) [Y/n/q] `);
	const answer = await new Promise<string | null>((resolve) => {
		const onClose = () => resolve(null);
		rl.once("close", onClose);
		rl.question("", (ans) => {
			rl.off("close", onClose);
			resolve(ans.trim().toLowerCase());
		});
	});
	if (answer === null || answer === "q" || answer === "quit") return null;
	const trusted = answer === "" || answer === "y" || answer === "yes";
	await setFolderTrust(cwd, trusted, homeDir);
	return trusted;
}

export async function runInteractiveTui(options: InteractiveTuiOptions): Promise<number> {
	let session = options.session;
	const input = options.input ?? process.stdin;
	const output = options.output ?? process.stdout;
	const ttyInput = input instanceof ReadStream ? input : null;
	const ttyOutput = output instanceof WriteStream ? output : null;
	const settings = loadSettings(session.homeDir);
	const detectedTerminalMode = await probeTerminalTheme(settings["theme"], ttyInput, ttyOutput);
	let palette: TuiPalette = TUI_PALETTES[detectedTerminalMode];
	let showThinking = settings["thinking"] !== false;
	let toolVisibility: ToolVisibilityMode = parseToolVisibility(settings["tool_visibility"]);

	const terminal = ttyInput && ttyOutput && process.env["TERM"] !== "dumb"
		? new TerminalPrompt(ttyInput, ttyOutput)
		: null;
	terminal?.setPalette(palette);
	const cols = () => terminal?.columns ?? 100;

	const barKind: BarKind =
		settings["context_bar"] === "line" || settings["context_bar"] === "block" ? settings["context_bar"] : "wide";

	const rl = terminal?.reader ?? createInterface({ input, crlfDelay: Infinity });
	const lineQueue: DraftInput[] = [];
	const subpromptQueue: string[] = [];
	let lineWaiter: ((draft: DraftInput | null) => void) | null = null;
	let subpromptWaiter: ((line: string | null) => void) | null = null;
	let subpromptAbort: AbortController | null = null;
	let inSubprompt = false;
	let inSelectionViewport = false;
	let closed = false;
	const attachments = new TerminalImages();
	const makeMessage = (draft: DraftInput) =>
		attachments.message(draft.text, session.workdir, session.agent.cfg.image_max_bytes, print, draft.plainRefs);
	type QueuedTurn = PromptMessage & { readonly plainRefs: readonly PlainRefSpan[] };
	type PendingPrompt = QueuedTurn & { readonly id: string; readonly sequence: number; readonly rawText?: string };
	let sequence = 0;
	const steering: PendingPrompt[] = [];
	const nextTurns: PendingPrompt[] = [];
	const returnedBySession = new Map<string, DraftInput[]>();
	const quoteOriginsBySession = new Map<string, QuoteSelection[]>();
	const getReturned = (): DraftInput[] => {
		let list = returnedBySession.get(session.sessionDir);
		if (!list) {
			list = [];
			returnedBySession.set(session.sessionDir, list);
		}
		return list;
	};
	const returnDraft = (draft: DraftInput) => {
		if (terminal && !terminal.reader.line) terminal.insert(draft.text, 0, { plainRefs: draft.plainRefs });
		else getReturned().push(draft);
	};
	const returnDraftBatch = (drafts: readonly DraftInput[]) => {
		if (drafts.length === 0) return;
		const list = getReturned();
		if (terminal && !terminal.reader.line) {
			const [first, ...rest] = drafts;
			terminal.insert(first!.text, 0, { plainRefs: first!.plainRefs });
			for (let i = rest.length - 1; i >= 0; i -= 1) list.push(rest[i]!);
			return;
		}
		for (let i = drafts.length - 1; i >= 0; i -= 1) list.push(drafts[i]!);
	};
	let processLine = (draft: DraftInput): void => { lineQueue.push(draft); };
	let onClose = () => {};
	rl.on("line", (line) => processLine(terminal ? terminal.submittedDraft(line) : plainDraft(line)));
	const readSubpromptLine = (): Promise<string | null> => {
		if (subpromptAbort?.signal.aborted) return Promise.resolve(null);
		if (subpromptQueue.length > 0) return Promise.resolve(subpromptQueue.shift()!);
		if (!terminal && lineQueue.length > 0) return Promise.resolve(lineQueue.shift()!.text);
		if (closed) return Promise.resolve(null);
		return new Promise<string | null>((resolve) => {
			subpromptWaiter = resolve;
		});
	};
	const cancelSubprompt = (): void => {
		if (!inSubprompt) return;
		subpromptAbort?.abort();
		subpromptQueue.length = 0;
		const w = subpromptWaiter;
		subpromptWaiter = null;
		w?.(null);
	};
	rl.once("close", () => {
		closed = true;
		onClose();
	});

	const printRaw = (styledText: string) => {
		if (terminal) terminal.print(styledText);
		else output.write(`${terminalText(styledText)}\n`);
	};
	const print = (line: string) => {
		const text = terminalText(line);
		if (terminal) terminal.print(text);
		else output.write(`${text}\n`);
	};

	const showSession = (resumed: boolean): void => {
		const snap = session.statusSnapshot();
		const cfg = session.agent.cfg;
		const effortText = sessionEffortDisplay(session);
		const metaParts = [
			snap.model,
			effortText,
			snap.provider !== "openai-responses" ? snap.provider : "",
			`sandbox:${snap.sandboxMode}`,
		].filter(Boolean);
		const infoLines = [
			metaParts.join(" · "),
			formatShortPath(session.workdir),
		];
		if (terminal) {
			const bannerLines = renderBrandBanner(palette, CORE_VERSION, infoLines, cols(), true);
			printRaw(`\n${bannerLines.join("\n")}\n`);
			if (resumed) {
				printRaw(styleText(`  Resumed ${snap.sessionId} · ${snap.turn} turn(s)`, { fg: palette.dim }));
				const md = session.exportMarkdown().trim();
				if (md) printRaw(renderAssistantReply(md, palette, cols()));
			}
		} else {
			print(`${resumed ? "Resumed" : "FreeHandTS"} ${snap.sessionId} · ${session.workdir}`);
			if (resumed) print(session.exportMarkdown());
			print(`${metaParts.join(" · ")} · /help for commands`);
		}
		if (!resumed && !cfg.api_base?.startsWith("http://127.0.0.1") && !cfg.api_base?.startsWith("http://localhost")) {
			const authIssue = credentialsProblem(cfg as unknown as Record<string, never>, session.homeDir);
			if (authIssue) {
				printRaw(`  ${styleText("!", { fg: palette.warn, bold: true })} ${styleText("No credentials configured for this provider. Run /login to connect.", { fg: palette.warn })}`);
			}
		}
	};

	try {
		if (!options.resumed) {
			const trusted = await promptFolderTrustIfNeeded(session.workdir, session.homeDir, rl, output);
			if (trusted === null) {
				rl.close();
				return 0;
			}
			await session.setProjectInstructions(trusted);
		}
		showSession(options.resumed ?? false);
		terminal?.start();
	} catch (error) {
		rl.close();
		throw error;
	}

	let turnState: "idle" | "running" | "stopping" = "idle";
	let turnStartedMs = 0;
	let streamChars = 0;
	let commandStartedMs = 0;
	let activeSlam: ContextSlam | null = null;
	let slamTimer: ReturnType<typeof setInterval> | null = null;
	let pulseTimer: ReturnType<typeof setInterval> | null = null;
	let activityText = "";
	let preview = "";
	let userShell: AbortController | null = null;
	let activeShellPromise: Promise<void> | null = null;
	let fullToolOutput = false;
	let activeTool: ActiveToolExecution | null = null;
	let editingPending: {
		readonly id: string;
		readonly kind: "steering" | "next";
		readonly stashed: DraftInput;
	} | null = null;

	type PendingEntry =
		| { readonly kind: "steering"; readonly item: PendingPrompt }
		| { readonly kind: "next"; readonly item: PendingPrompt; readonly nextPos: number };

	const listPendingEntries = (): PendingEntry[] => {
		const entries: PendingEntry[] = [
			...steering.map((item): PendingEntry => ({ kind: "steering", item })),
			...nextTurns.map((item, idx): PendingEntry => ({ kind: "next", item, nextPos: idx + 1 })),
		];
		entries.sort((a, b) => a.item.sequence - b.item.sequence);
		return entries;
	};

	const shortPreview = (text: string, maxChars = 56): string => {
		const clean = safeInlineText(text).replace(/\s+/g, " ").trim();
		return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`;
	};

	const printPendingQueue = (): void => {
		const snapId = session.statusSnapshot().sessionId;
		const pending = listPendingEntries();
		const saved = getReturned();
		if (pending.length === 0 && saved.length === 0) {
			print(`No pending messages for session ${snapId}.`);
			return;
		}
		const lines: string[] = [`Pending queue (session ${snapId}):`];
		for (let i = 0; i < pending.length; i += 1) {
			const entry = pending[i]!;
			const projection = projectPendingItem(
				{ id: entry.item.id, state: entry.kind === "steering" ? "queued" : "next" },
				turnState === "stopping" ? "stopping" : turnState !== "idle" ? "accepting" : "idle",
			);
			const badge =
				entry.kind === "steering"
					? projection.label
					: `${projection.label} #${entry.nextPos}`;
			lines.push(`  ${i + 1}. [${badge}] ${shortPreview(entry.item.rawText ?? entry.item.text, 72)}`);
		}
		if (saved.length > 0) {
			lines.push(`  Paused drafts: ${saved.length} (↑ on empty input or /retract to move to draft)`);
		}
		lines.push("Actions: Enter this turn · Ctrl+Enter or /queue <text> next turn · Alt+Up edit in place · /retract [n] move to draft · /retract drop [n] remove");
		print(lines.join("\n"));
	};

	const placeDraftForEdit = (draft: DraftInput): void => {
		if (!terminal) {
			getReturned().push(draft);
			return;
		}
		if (!terminal.reader.line) {
			terminal.insert(draft.text, 0, { plainRefs: draft.plainRefs });
		} else {
			terminal.prependBlock(draft.text, draft.plainRefs);
		}
	};

	const handleRetractCommand = (rawArg: string): void => {
		const trimmedArg = rawArg.trim();
		const isDrop = /^(?:drop|--drop)(?:\s|$)/i.test(trimmedArg);
		const numStr = isDrop ? trimmedArg.replace(/^(?:drop|--drop)\s*/i, "").trim() : trimmedArg;
		const pending = listPendingEntries();
		const saved = getReturned();

		if (pending.length === 0) {
			if (saved.length > 0 && !numStr) {
				const draft = saved.pop()!;
				if (isDrop) {
					print(`Retracted saved draft: ${shortPreview(draft.text)}`);
				} else {
					placeDraftForEdit(draft);
					print("Saved draft restored for editing.");
				}
				refresh();
				return;
			}
			print("No pending messages to retract.");
			return;
		}

		let targetIndex = pending.length - 1;
		if (numStr) {
			if (!/^\d+$/.test(numStr)) {
				print(`Invalid queue number: ${safeInlineText(numStr)}`);
				return;
			}
			const parsed = Number(numStr);
			if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > pending.length) {
				print(`Queue number out of range (1-${pending.length}): ${safeInlineText(numStr)}`);
				return;
			}
			targetIndex = parsed - 1;
		}

		const target = pending[targetIndex]!;
		const displayNum = targetIndex + 1;
		if (target.kind === "next") {
			const idx = nextTurns.findIndex((item) => item.id === target.item.id);
			if (idx >= 0) nextTurns.splice(idx, 1);
			if (isDrop) {
				print(`Retracted next-turn message #${displayNum} before delivery: ${shortPreview(target.item.text)}`);
			} else {
				placeDraftForEdit(plainDraft(target.item.text, target.item.plainRefs));
				print("Next turn taken back.");
			}
			refresh();
			return;
		}

		if (!session.agent.unqueueMessage(target.item.text, target.item.id)) {
			print("The model is already receiving that message.");
			return;
		}
		const idx = steering.findIndex((item) => item.id === target.item.id);
		if (idx >= 0) steering.splice(idx, 1);
		if (isDrop) {
			print(`Retracted queued message #${displayNum} before delivery: ${shortPreview(target.item.rawText ?? target.item.text)}`);
		} else {
			placeDraftForEdit(plainDraft(target.item.rawText ?? target.item.text, target.item.plainRefs));
			print("Pending message taken back.");
		}
		refresh();
	};

	const refresh = () => {
		if (!terminal) return;
		const width = cols();
		const above: string[] = [];
		if (activeSlam) {
			above.push(
				...renderSlamStage({
					slam: activeSlam,
					width,
					palette,
					originCol: 10,
					originWidth: Math.max(8, barWidth(width, barKind)),
					kind: barKind,
				}).map(cellsToAnsi),
			);
		} else if (turnState !== "idle" || userShell || editingPending) {
			const pending = listPendingEntries().map((entry) => ({
				text: entry.item.rawText ?? entry.item.text,
				kind: entry.kind,
			}));
			const tailLines = preview ? preview.split("\n").filter(Boolean) : [];
			const editLabel = editingPending
				? `Editing pending (${editingPending.kind === "steering" ? "This turn" : "Next turn"}) · Enter saves · Esc restores your draft`
				: null;
			above.push(
				...renderActivityLines(
					{
						busy: turnState !== "idle" || userShell !== null,
						stopping: turnState === "stopping",
						sessionId: session.statusSnapshot().sessionId,
						activityText,
						startedMs: turnStartedMs || Date.now(),
						streamChars,
						runningCommand: activeTool?.command ?? null,
						commandStartedMs: commandStartedMs || Date.now(),
						tailLines,
						queued: pending,
						editingBanner: editLabel,
					},
					palette,
					width,
				),
			);
		}
		const pendingCount = steering.length + nextTurns.length;
		const rightHint = editingPending
			? "Enter save edit · Esc restore draft"
			: pendingCount > 0
				? `${pendingCount} pending · Alt+Up edit · ↑ draft`
				: fullToolOutput
					? "Ctrl+O fold output · ? shortcuts"
					: "? shortcuts · Alt+P model";
		const footer = buildFooterLine(session, width, palette, barKind, rightHint);
		terminal.setDock(above, footer);
	};

	const stopPulse = () => {
		if (pulseTimer) {
			clearInterval(pulseTimer);
			pulseTimer = null;
		}
	};

	const startPulse = () => {
		if (!terminal || pulseTimer) return;
		pulseTimer = setInterval(() => {
			if (turnState !== "idle" || userShell) refresh();
			else stopPulse();
		}, 140);
	};

	const finishSlam = () => {
		if (slamTimer) clearInterval(slamTimer);
		slamTimer = null;
		if (!activeSlam) return;
		printRaw(cellsToAnsi(activeSlam.resultLine(palette)));
		activeSlam = null;
	};

	const runUserTurn = async ({ text, images, plainRefs }: QueuedTurn): Promise<boolean> => {
		turnState = "running";
		turnStartedMs = Date.now();
		streamChars = 0;
		activityText = `Waiting for ${session.agent.cfg.model}`;
		startPulse();
		printRaw(`\n${renderUserTurn(text, palette, cols())}`);
		refresh();

		const draft: Array<{ kind: "text" | "reasoning"; text: string }> = [];
		let succeeded = false;
		let finalStatus = "error";
		let finalSummary: string | null = null;

		const clearDraft = () => {
			draft.length = 0;
			preview = "";
			refresh();
		};

		const showDelta = (nextKind: "text" | "reasoning", delta: string) => {
			streamChars += delta.length;
			let part = draft.at(-1);
			if (part?.kind !== nextKind) {
				part = { kind: nextKind, text: "" };
				draft.push(part);
			}
			part.text += delta;
			const trimmed = part.text.trimEnd();
			preview = trimmed.slice(trimmed.lastIndexOf("\n") + 1);
			refresh();
		};

		const commitDraft = (replyText: string) => {
			const parts = draft.slice();
			clearDraft();
			if (showThinking) {
				for (const part of parts) {
					if (part.kind === "reasoning" && part.text.trim()) {
						printRaw(renderReasoningBlock(part.text, palette, cols()));
					}
				}
			}
			if (replyText) {
				printRaw(terminal ? renderAssistantReply(replyText, palette, cols()) : terminalText(replyText));
			}
		};

		try {
			for await (const ev of session.submitStream(text, images)) {
				handleStreamEvent(ev);
			}
		} catch (error) {
			clearDraft();
			if (error instanceof SessionBusyError) returnDraft(plainDraft(text, plainRefs));
			finalStatus = "error";
			finalSummary = error instanceof Error ? error.message : String(error);
		} finally {
			stopPulse();
			clearDraft();
			finishSlam();
			activeTool = null;
			activityText = "";
			turnState = "idle";
			const elapsed = ((Date.now() - turnStartedMs) / 1000).toFixed(1);
			if (terminal) {
				printRaw(renderTurnReceipt(finalStatus, elapsed, succeeded ? null : finalSummary, palette, cols()));
				if (!succeeded && finalSummary && /HTTP 401|API key|authentication|sign in/i.test(finalSummary)) {
					printRaw(`  ${styleText("Tip:", { fg: palette.accent, bold: true })} ${styleText("Run /login to configure credentials, then press ↑ to resend.", { fg: palette.dim })}`);
				}
			} else {
				if (!succeeded && finalSummary) print(`  [${finalStatus}] ${finalSummary}`);
				print(`${buildFooterLine(session, cols(), palette, barKind, "")} · ${elapsed}s\n`);
			}
			refresh();
		}
		return succeeded;

		function handleStreamEvent(ev: SessionEvent): void {
			switch (ev.type) {
				case "model_call":
					if (turnState === "stopping") session.cancel();
					clearDraft();
					activityText = `Waiting for ${session.agent.cfg.model}`;
					refresh();
					break;
				case "reasoning_delta":
					activityText = "Thinking";
					showDelta("reasoning", ev.delta);
					break;
				case "text_delta":
					activityText = "Writing";
					showDelta("text", ev.delta);
					break;
				case "assistant_part":
					if (toolVisibility !== "zen") commitDraft(ev.text);
					else clearDraft();
					break;
				case "tool_start": {
					const command = extractToolCommand(ev.args);
					const timeout = extractToolTimeout(ev.args) ?? session.agent.cfg.bash_timeout_s;
					const desc = extractToolDescription(ev.args);
					commandStartedMs = Date.now();
					activeTool = {
						tool: ev.name,
						command,
						description: desc,
						timeoutS: timeout,
						outputPath: ev.outputPath,
					};
					activityText = desc ? `Running ${ev.name} · ${desc}` : `Running ${ev.name}`;
					if (toolVisibility === "show_all") {
						printRaw(renderToolStartStyled(ev.name, ev.args, session.agent.cfg.bash_timeout_s, fullToolOutput, palette, cols()));
					}
					refresh();
					break;
				}
				case "tool_end": {
					const outputPath = activeTool?.outputPath ?? null;
					const command = activeTool?.command ?? extractToolCommand(ev.args);
					const failed = /\[exit [1-9]|\[timed out|\[error|\[stopped/i.test(ev.result);
					activeTool = null;
					if (toolVisibility === "show_all" || (toolVisibility === "hide_successful" && failed)) {
						if (toolVisibility === "hide_successful" && failed) {
							printRaw(renderToolStartStyled(ev.name, ev.args, session.agent.cfg.bash_timeout_s, fullToolOutput, palette, cols()));
						}
						const rendered = renderToolEndStyled(ev.name, command, ev.result, outputPath, fullToolOutput, palette);
						if (rendered) printRaw(rendered);
					}
					activityText = `Waiting for ${session.agent.cfg.model}`;
					refresh();
					break;
				}
				case "context_edit": {
					finishSlam();
					const win = session.agent.cfg.context_window ?? 272_000;
					const beforeShare = ev.tokensBefore ? ev.tokensBefore / win : 0.4;
					const afterShare = ev.tokensAfterEst ? ev.tokensAfterEst / win : beforeShare * 0.5;
					const note = `${ev.before} → ${ev.after} items`;
					if (terminal && cols() >= 72 && ev.after < ev.before) {
						activeSlam = new ContextSlam({
							beforeShare,
							afterShare,
							note,
							byModel: ev.when !== "between turns",
						});
						slamTimer = setInterval(() => {
							if (activeSlam?.isDone()) finishSlam();
							refresh();
						}, 33);
					} else {
						printRaw(`${styleText(THREAD_BRANCH, { fg: palette.rule })}${styleText(`◆ Context edited (${note})`, { fg: palette.accent })}`);
					}
					break;
				}
				case "retry":
					clearDraft();
					activityText = `Retrying (${ev.reason}, attempt ${ev.attempt})`;
					refresh();
					break;
				case "transport_fallback":
					clearDraft();
					activityText = ev.message;
					refresh();
					break;
				case "delivered": {
					const index = ev.id
						? steering.findIndex((message) => message.id === ev.id)
						: steering.findIndex((message) => message.text === ev.text);
					if (index >= 0) steering.splice(index, 1);
					const deliveryKind = ev.steered ? "delivered live" : "delivered next step";
					printRaw(
						`${styleText(THREAD_BRANCH, { fg: palette.rule })}${styleText("↳ ", { fg: palette.accent })}${styleText(`[${deliveryKind} · ${session.statusSnapshot().sessionId}] Sent to the model: ${ev.text}${ev.steered ? " (live)" : ""}`, { fg: palette.dim })}`,
					);
					refresh();
					break;
				}
				case "compaction_start":
					clearDraft();
					activityText = ev.reason === "overflow" ? "Compacting context (fallback)" : "Compacting context";
					if (!terminal) {
						print(`◆ Compacting context (${ev.reason})…`);
					}
					refresh();
					break;
				case "compaction": {
					const head =
						ev.reason === "overflow" ? "Context nearly full, compacted as a fallback" : "Context compacted";
					const note = `${head}: ${ev.tokensBefore.toLocaleString("en-US")} → ~${ev.estimatedTokensAfter.toLocaleString("en-US")} tokens (${ev.oldItems} → ${ev.newItems} items)`;
					printRaw(
						`${styleText(THREAD_BRANCH, { fg: palette.rule })}${styleText(`◆ ${note}`, { fg: palette.dim })}`,
					);
					activityText = `Waiting for ${session.agent.cfg.model}`;
					refresh();
					break;
				}
				case "compaction_failed":
					printRaw(
						`${styleText(THREAD_BRANCH, { fg: palette.rule })}${styleText(`◆ Context compaction skipped: ${terminalText(ev.error)}`, { fg: palette.warn })}`,
					);
					activityText = `Waiting for ${session.agent.cfg.model}`;
					refresh();
					break;
				case "turn_result":
					finalStatus = ev.result.status;
					finalSummary = ev.result.summary;
					succeeded = ev.result.status === "replied" || ev.result.status === "done";
					if (succeeded) {
						commitDraft(ev.result.summary);
						const sid = session.sessionDir;
						if (terminal && !autoTitledSessions.has(sid) && autoTitlesEnabled(session.homeDir)) {
							autoTitledSessions.add(sid);
							void autoTitleSession(sid, { homeDir: session.homeDir, signal: titleAbort.signal }).catch(() => {});
						}
					} else clearDraft();
					break;
				default:
					break;
			}
		}
	};

	const runSubpromptSession = async <T>(
		label: string,
		run: (signal: AbortSignal) => Promise<T | null>,
		secret = false,
	): Promise<{ readonly value: T | null; readonly aborted: boolean }> => {
		const existingAbort = inSubprompt ? subpromptAbort : null;
		const controller = existingAbort ?? new AbortController();
		if (!existingAbort) {
			inSubprompt = true;
			subpromptQueue.length = 0;
			subpromptAbort = controller;
			terminal?.setSubprompt(label, secret);
		}
		let value: T | null = null;
		try {
			if (!controller.signal.aborted) {
				const pending = run(controller.signal);
				value = await new Promise<T | null>((resolve, reject) => {
					const onAbort = () => {
						pending.catch(() => {});
						resolve(null);
					};
					if (controller.signal.aborted) {
						onAbort();
						return;
					}
					controller.signal.addEventListener("abort", onAbort, { once: true });
					pending.then(
						(result) => {
							controller.signal.removeEventListener("abort", onAbort);
							resolve(controller.signal.aborted ? null : result);
						},
						(error) => {
							controller.signal.removeEventListener("abort", onAbort);
							if (controller.signal.aborted) resolve(null);
							else reject(error);
						},
					);
				});
			}
		} finally {
			inSubprompt = false;
			subpromptWaiter = null;
			subpromptQueue.length = 0;
			if (subpromptAbort === controller) subpromptAbort = null;
			terminal?.setSubprompt(null);
			terminal?.setSubpromptPicker(null);
		}
		return { value, aborted: controller.signal.aborted };
	};

	const switchModelSlug = async (rawChoice: string): Promise<void> => {
		const beforeEffort = session.agent.cfg.reasoning_effort;
		if (rawChoice.startsWith("conn:")) {
			const cid = rawChoice.slice(5);
			await applyConnectionToSessionAndDefaults(session, {
				kind: "activate",
				connectionId: cid,
			});
			const afterOffered = modelEfforts(readSessionConfig(session.sessionDir), session.agent.cfg.model, session.homeDir);
			if (session.agent.cfg.reasoning_effort !== beforeEffort && afterOffered.length > 0) {
				printRaw(`  ${styleText(`Reasoning effort: ${effortLabel(beforeEffort, afterOffered)} → ${effortLabel(session.agent.cfg.reasoning_effort, afterOffered)} (${session.agent.cfg.model} takes ${effortsText(afterOffered)})`, { fg: palette.dim })}`);
			}
			return;
		}
		const sessionCfgBefore = readSessionConfig(session.sessionDir);
		const hasSavedList = savedModelsForConfig(sessionCfgBefore, session.homeDir) !== null;
		const matchedService =
			!hasSavedList && !gatewaySetting(sessionCfgBefore)
				? Object.values(SERVICES).find((s) => s.model === rawChoice)
				: undefined;
		if (matchedService && matchedService.provider !== session.agent.cfg.provider) {
			const store = new AuthStore(session.homeDir);
			if (store.resolveApiKey(matchedService.api_key_env)) {
				await applyConnectionToSessionAndDefaults(session, {
					kind: "service",
					provider: matchedService.provider,
					apiBase: matchedService.api_base ?? null,
					apiKeyEnv: matchedService.api_key_env,
					auth: "api_key",
					model: rawChoice,
					overrideExistingModel: true,
					label: matchedService.label,
				});
				const afterOffered = modelEfforts(readSessionConfig(session.sessionDir), session.agent.cfg.model, session.homeDir);
				if (session.agent.cfg.reasoning_effort !== beforeEffort && afterOffered.length > 0) {
					printRaw(`  ${styleText(`Reasoning effort: ${effortLabel(beforeEffort, afterOffered)} → ${effortLabel(session.agent.cfg.reasoning_effort, afterOffered)} (${session.agent.cfg.model} takes ${effortsText(afterOffered)})`, { fg: palette.dim })}`);
				}
				return;
			}
		}
		await session.switchModel(rawChoice);
		const sessionCfgAfter = readSessionConfig(session.sessionDir);
		if (sessionMatchesActiveConnection(sessionCfgAfter, undefined, session.homeDir)) {
			await saveSetting("model", rawChoice, session.homeDir);
		}
		const afterOffered = modelEfforts(sessionCfgAfter, session.agent.cfg.model, session.homeDir);
		if (session.agent.cfg.reasoning_effort !== beforeEffort && afterOffered.length > 0) {
			printRaw(`  ${styleText(`Reasoning effort: ${effortLabel(beforeEffort, afterOffered)} → ${effortLabel(session.agent.cfg.reasoning_effort, afterOffered)} (${session.agent.cfg.model} takes ${effortsText(afterOffered)})`, { fg: palette.dim })}`);
		}
	};

	const openInteractiveSelection = async (): Promise<void> => {
		if (inSelectionViewport) return;
		if (!terminal) {
			print("Interactive text selection requires a TTY. Use /copy, /copy <n>, or /copy code.");
			return;
		}
		const entries = readSelectableSessionEntries(session.sessionDir, activeTool);
		if (entries.length === 0) {
			terminal.flash("No conversation text to select yet");
			print("No conversation text to select yet.");
			return;
		}
		inSelectionViewport = true;
		try {
			const res = await terminal.openSelectionViewport({
				title: "Select & Copy",
				entries,
				onCopy: (text) => copyToClipboard(text, ttyOutput ?? undefined),
			});
			if (res.copied && res.copiedText) {
				printRaw(
					`  ${styleText("✓", { fg: palette.ok, bold: true })} Copied ${res.copiedText.length} chars to clipboard.`,
				);
			}
		} finally {
			inSelectionViewport = false;
			refresh();
		}
	};

	const autoTitledSessions = new Set<string>();
	const titleAbort = new AbortController();
	const openInteractiveModelPicker = async (): Promise<void> => {
		if (!terminal) return;
		// Refresh available remote models with a short timeout before opening the picker.
		try {
			const cfg = session.agent.cfg;
			const creds = await resolveConnectionCredentials(cfg, new AuthStore(session.homeDir), { forceRefresh: false });
			const apiBase = cfg.api_base || getProvider(cfg.provider).defaultApiBase;
			if (apiBase && (creds.token || cfg.auth === "none")) {
				await refreshModelsCache({
					token: creds.token,
					apiBase,
					provider: cfg.provider,
					homeDir: session.homeDir,
					timeoutMs: 2_500,
				});
			}
		} catch {
			// Fall back silently to locally cached and built-in model lists.
		}
		const items = availableModelItems(session);
		const picked = await terminal.pickOverlay({
			title: "Switch model or saved connection (type to filter or enter a custom model slug)",
			items,
			allowCustom: true,
			hint: "↑↓ move · Enter switch · Esc cancel",
		});
		if (picked.kind === "cancelled") return;
		const slug = picked.kind === "selected" ? picked.item.id : picked.value;
		await switchModelSlug(slug);
		printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} ${styleText(`Switched model to ${session.agent.cfg.model}`, { fg: palette.accent, bold: true })} (${session.agent.cfg.provider})`);
		refresh();
	};

	const openInteractiveLogin = async (): Promise<void> => {
		if (!terminal) {
			print("Run `freehandts login <service>` to save an API key.");
			return;
		}
		const serviceItems: OverlayPickerItem[] = [
			{ id: "chatgpt", label: "Continue with ChatGPT", detail: "Browser OAuth sign-in" },
			...Object.entries(LOGIN_SERVICES).map(([id, spec]) => ({
				id,
				label: spec.label,
				detail: isCloudService(id)
					? (CLOUD_PRESETS[id].key ?? "Google Application Default Credentials")
					: `${SERVICES[id]!.api_key_env} · ${SERVICES[id]!.model ?? defaultModelForProvider(SERVICES[id]!.provider) ?? "custom"}`,
			})),
		];
		serviceItems.push({ id: "copilot", label: "GitHub Copilot", detail: "GitHub device sign-in" });
		const chosen = await terminal.pickOverlay({
			title: "Connect a model provider (shared with Desktop via ~/.freehandts)",
			items: serviceItems,
			hint: "↑↓ choose provider · Enter continue · Esc cancel",
		});
		if (chosen.kind !== "selected") return;
		if (chosen.item.id === "chatgpt") {
			const openBrowserUrl = (url: string) => {
				try {
					const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
					const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
					const child = spawn(cmd, args, { stdio: "ignore", detached: true });
					child.unref();
				} catch {
					// Browser open is best-effort; URL is printed below.
				}
			};
			try {
				const { account } = await loginWithChatGpt(new AuthStore(session.homeDir), {
					notify: (msg) => printRaw(`  ${msg}`),
					openBrowser: openBrowserUrl,
				});
				printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Signed in with ChatGPT${account.email ? ` as ${account.email}` : ""}.`);
			} catch (err) {
				printRaw(`  ${styleText("!", { fg: palette.err, bold: true })} ${err instanceof Error ? err.message : String(err)}`);
			}
			refresh();
			return;
		}
		if (chosen.item.id === "copilot") {
			if (!copilotAvailable(session.homeDir)) {
				printRaw(`  ${styleText("!", { fg: palette.err, bold: true })} ${copilotInstallHint(session.homeDir)}`);
				refresh();
				return;
			}
			let account = await copilotExistingStatus(session.homeDir).catch(() => null);
			let runDeviceLogin = !account?.authenticated;
			if (account?.authenticated) {
				const reuseChoice = await terminal.pickOverlay({
					title: "GitHub Copilot is already authenticated",
					items: [
						{
							id: "use-existing",
							label: "Use current GitHub Copilot account",
							detail: account.login || "verified environment token",
						},
						{
							id: "new-account",
							label: "Sign in with a different GitHub account",
							detail: "Starts a new GitHub device sign-in",
						},
					],
					hint: "↑↓ choose option · Enter continue · Esc cancel",
				});
				if (reuseChoice.kind !== "selected") {
					refresh();
					return;
				}
				runDeviceLogin = reuseChoice.item.id === "new-account";
			}
			if (runDeviceLogin) {
				const { value: consentLine, aborted: consentAborted } = await runSubpromptSession("Allow file storage [y/N]> ", async () => {
					printRaw(`  ${copilotStorageNotice(session.homeDir)}`);
					printRaw("  Keep the sign-in in that file? [y/N] (Esc cancels):");
					return await readSubpromptLine();
				});
				if (consentAborted || !/^(y|yes)$/i.test((consentLine ?? "").trim())) {
					printRaw("  Nothing was saved.");
					refresh();
					return;
				}
				const { value: signedIn, aborted } = await runSubpromptSession("GitHub Copilot (Esc cancels)> ", async (signal) => {
					try {
						return await copilotLogin(
							session.homeDir,
							(url, code) => printRaw(`  Open ${url} and enter ${code}.`),
							{ allowPlaintext: true, signal },
						);
					} catch (err) {
						if (err instanceof CancelledError) return null;
						const detail = err instanceof Error ? err.message : "GitHub Copilot sign-in failed.";
						printRaw(`  ${styleText("✕", { fg: palette.err, bold: true })} ${detail}`);
						return null;
					}
				});
				if (aborted || !signedIn?.authenticated) {
					if (aborted) terminal.flash("Login cancelled");
					refresh();
					return;
				}
				account = signedIn;
			}
			if (!account?.authenticated) {
				refresh();
				return;
			}
			try {
				await applyConnectionToSessionAndDefaults(session, {
					kind: "login", id: "copilot", name: "GitHub Copilot", config: COPILOT_CONNECTION, makeDefault: true,
				});
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				printRaw(`  ${styleText("✕", { fg: palette.err, bold: true })} Could not switch connection: ${detail}`);
				refresh();
				return;
			}
			printRaw(
				`  ${styleText("✓", { fg: palette.ok, bold: true })} Connected to ${styleText("GitHub Copilot", { fg: palette.accent, bold: true })}${account.login ? ` (${account.login})` : ""}.`,
			);
			refresh();
			return;
		}
		if (isCloudService(chosen.item.id)) {
			const service = chosen.item.id;
			const spec = CLOUD_PRESETS[service];
			const store = new AuthStore(session.homeDir);
			const { value, aborted } = await runSubpromptSession(`${spec.place}> `, async (signal) => {
				const region = process.env["AWS_REGION"] || process.env["AWS_DEFAULT_REGION"] || "us-east-1";
				const project =
					process.env["GOOGLE_CLOUD_PROJECT"] || process.env["CLOUDSDK_CORE_PROJECT"] || process.env["GCLOUD_PROJECT"] || "";
				const fallback = spec.place === "region" ? region : spec.place === "project" ? project : "";
				printRaw(`Enter the ${spec.place}${fallback ? ` [${fallback}]` : ""}:`);
				const place = await readSubpromptLine();
				if (place === null) return null;
				const places: Record<string, string> = { [spec.place]: place.trim() || fallback };
				if (spec.place === "resource") {
					printRaw(`Enter the deployment name [${spec.model}]:`);
					const deployment = await readSubpromptLine();
					if (deployment === null) return null;
					places["deployment"] = deployment.trim() || spec.model;
				} else if (spec.place === "project") {
					printRaw("Enter the location [global]:");
					const location = await readSubpromptLine();
					if (location === null) return null;
					places["location"] = location.trim() || "global";
				}
				const target = cloudConnection(service, places);
				if (target.config.auth === "google") {
					await resolveConnectionCredentials(target.config, store, { signal });
				} else if (!connectionApiKey(target.config, store)) {
					terminal?.setSubprompt("API key> ", true);
					printRaw(`Enter the API key for ${target.name} (hidden):`);
					const key = (await readSubpromptLine())?.trim();
					if (!key || signal.aborted) return null;
					await store.setApiKey(target.config.api_key_env!, key);
				}
				return target;
			});
			if (!value || aborted) return;
			try {
				await applyConnectionToSessionAndDefaults(session, {
					kind: "login",
					id: value.id,
					name: value.name,
					config: value.config,
					makeDefault: true,
				});
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				printRaw(`  ${styleText("✕", { fg: palette.err, bold: true })} Could not switch connection: ${detail}`);
				refresh();
				return;
			}
			printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Connected to ${styleText(value.name, { fg: palette.accent, bold: true })} (${session.agent.cfg.model}).`);
			refresh();
			return;
		}
		const spec = SERVICES[chosen.item.id];
		if (!spec) return;
		const { value: key, aborted } = await runSubpromptSession(
			`${spec.api_key_env}> `,
			async () => {
				printRaw(`  ${styleText(`Paste API key for ${spec.label} (saved with mode 0600, Esc cancels):`, { fg: palette.dim })}`);
				return await readSubpromptLine();
			},
			true,
		);
		if (aborted || !key?.trim()) {
			terminal.flash("Login cancelled");
			return;
		}
		const store = new AuthStore(session.homeDir);
		await store.setApiKey(spec.api_key_env, key.trim());
		try {
			await applyConnectionToSessionAndDefaults(session, {
				kind: "service",
				provider: spec.provider,
				apiBase: spec.api_base ?? null,
				apiKeyEnv: spec.api_key_env,
				auth: "api_key",
				model: spec.model ?? null,
				overrideExistingModel: false,
				label: spec.label,
			});
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			printRaw(`  ${styleText("✕", { fg: palette.err, bold: true })} Saved ${spec.api_key_env}, but could not switch connection: ${detail}`);
			refresh();
			return;
		}
		printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Saved ${spec.api_key_env} and switched to ${styleText(spec.label, { fg: palette.accent, bold: true })} (${session.agent.cfg.model}).`);
		refresh();
	};

	const confirmOverwriteConflict = async (message: string): Promise<boolean> => {
		if (terminal) {
			printRaw(`  ${styleText("!", { fg: palette.warn, bold: true })} ${message}`);
		} else {
			print(message);
			return false;
		}
		// "No" first: Enter by habit must never overwrite the user's own work.
		const picked = await terminal.pickOverlay({
			title: "Overwrite those changes too?",
			items: [
				{ id: "keep", label: "No, keep my changes", detail: "nothing is restored" },
				{ id: "overwrite", label: "Yes, overwrite them", detail: "/undo right after puts them back" },
			],
			hint: "↑↓ choose · Enter confirm · Esc cancel",
		});
		return picked.kind === "selected" && picked.item.id === "overwrite";
	};

	const offerPutBack = async (): Promise<boolean> => {
		const backup = session.overwrittenBackup();
		if (!backup || backup.paths.length === 0) return false;
		const listing =
			backup.paths.slice(0, 20).join(", ") +
			(backup.paths.length > 20 ? ` and ${backup.paths.length - 20} more` : "");
		if (!terminal) {
			print(`Overwritten changes are available for ${listing}. Run /undo put-back to restore them.`);
			return false;
		}
		const picked = await terminal.pickOverlay({
			title: `Put back your changes to ${safeInlineText(listing).slice(0, 60)} that the rewind replaced?`,
			items: [
				{ id: "undo", label: "No, undo the last turn instead", detail: "proceed to normal /undo" },
				{ id: "putback", label: "Yes, put them back", detail: "restore your overwritten file changes" },
			],
			hint: "↑↓ choose · Enter confirm · Esc cancel",
		});
		if (picked.kind !== "selected") {
			printRaw(`  ${styleText("Kept.", { fg: palette.dim })}`);
			return true;
		}
		if (picked.item.id !== "putback") return false;
		try {
			const done = await session.putBack();
			printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Put back ${done.files.length} file${done.files.length === 1 ? "" : "s"}.`);
		} catch (err) {
			printRaw(`  ${styleText("✕", { fg: palette.err, bold: true })} The files could not be restored: ${err instanceof Error ? err.message : String(err)}`);
		}
		return true;
	};

	const runInteractiveUndo = async (arg?: string): Promise<void> => {
		if (arg === "put-back") {
			try {
				const done = await session.putBack();
				const msg = `Put back ${done.files.length} file${done.files.length === 1 ? "" : "s"}.`;
				if (terminal) printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} ${msg}`);
				else print(msg);
			} catch (err) {
				const msg = `The files could not be restored: ${err instanceof Error ? err.message : String(err)}`;
				if (terminal) printRaw(`  ${styleText("✕", { fg: palette.err, bold: true })} ${msg}`);
				else print(msg);
			}
			return;
		}
		if (session.overwrittenBackup() && (await offerPutBack())) {
			return;
		}
		try {
			const preview = await session.undoPreview({ requireEnd: false });
			if (!preview) {
				if (terminal) printRaw(`  ${styleText("No checkpoints to undo.", { fg: palette.dim })}`);
				else print("No checkpoints to undo.");
				return;
			}
			const keptAny = preview.files.some((file) => file.kept);
			if (preview.conflicts.length > 0) {
				const conflictErr = new SnapshotConflict(preview.conflicts);
				if (!(await confirmOverwriteConflict(conflictErr.message))) {
					if (terminal) printRaw(`  ${styleText("Kept.", { fg: palette.dim })}`);
					return;
				}
				const undone = await session.undo({
					requireEnd: false,
					force: true,
					...(preview.token ? { expectedPreviewToken: preview.token } : {}),
				});
				if (undone) {
					const putBackHint = undone.overwritten.length > 0 ? " (/undo right after puts your overwritten changes back.)" : "";
					printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Restored ${undone.changes.length} file(s) to before "${undone.checkpoint.label}".${putBackHint}`);
				}
				return;
			}
			try {
				const undone = await session.undo({ requireEnd: false });
				if (!undone) {
					if (terminal) printRaw(`  ${styleText("No checkpoints to undo.", { fg: palette.dim })}`);
					else print("No checkpoints to undo.");
				} else {
					const keptNote = keptAny ? " (kept your edits in other lines)" : "";
					const msg = `Restored ${undone.changes.length} file(s) to before "${undone.checkpoint.label}"${keptNote}.`;
					if (terminal) printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} ${msg}`);
					else print(msg);
				}
			} catch (err) {
				if (!(err instanceof SnapshotConflict)) throw err;
				const freshPreview = await session.undoPreview({ requireEnd: false });
				if (!(await confirmOverwriteConflict(err.message))) {
					if (terminal) printRaw(`  ${styleText("Kept.", { fg: palette.dim })}`);
					return;
				}
				const undone = await session.undo({
					requireEnd: false,
					force: true,
					...(freshPreview?.token ? { expectedPreviewToken: freshPreview.token } : {}),
				});
				if (undone) {
					const putBackHint = undone.overwritten.length > 0 ? " (/undo right after puts your overwritten changes back.)" : "";
					printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Restored ${undone.changes.length} file(s) to before "${undone.checkpoint.label}".${putBackHint}`);
				}
			}
		} catch (err) {
			const detail = err instanceof SnapshotStalePreviewError || err instanceof SnapshotError ? err.message : String(err);
			if (terminal) printRaw(`  ${styleText("✕", { fg: palette.err, bold: true })} Undo refused: ${detail}`);
			else print(`Undo refused: ${detail}`);
		}
	};

	const openInteractiveRewind = async (): Promise<void> => {
		if (!terminal) return;
		const asked = session.askedMessages();
		if (asked.length === 0) {
			const backup = session.overwrittenBackup();
			const items: OverlayPickerItem[] = [
				...(backup
					? [{ id: "put-back", label: "Put back overwritten changes", detail: backup.paths.slice(0, 5).join(", ") }]
					: []),
				{ id: "undo", label: "Undo file changes from last turn", detail: "Restores workspace files to last checkpoint" },
			];
			const picked = await terminal.pickOverlay({
				title: "Undo / rewind files",
				items,
				hint: "Enter undo · Esc cancel",
			});
			if (picked.kind !== "selected") return;
			await runInteractiveUndo(picked.item.id === "put-back" ? "put-back" : undefined);
			refresh();
			return;
		}
		const turnItems: OverlayPickerItem[] = [...asked]
			.map((msg, idx) => ({
				id: String(idx),
				label: `#${idx + 1}  ${safeInlineText(msg.text.replace(/\s+/g, " ").trim()).slice(0, 72) || "(image message)"}`,
				detail: msg.imagesCount > 0 ? `${msg.imagesCount} image(s)` : undefined,
				filterText: `${idx + 1} ${msg.text}`,
			}))
			.reverse();
		const turnPick = await terminal.pickOverlay({
			title: "Backtrack or fork from a turn",
			items: turnItems,
			hint: "↑↓ choose turn · Enter actions · Esc cancel",
		});
		if (turnPick.kind !== "selected") return;
		const idx = Number(turnPick.item.id);
		const targetMsg = asked[idx];
		if (!targetMsg) return;
		let codeHint = "restores workspace files to before this turn";
		try {
			const preview = await session.rewindPreview(idx);
			if (preview.conflicts.length > 0) {
				codeHint = `${preview.conflicts.length} file(s) conflict with your edits (asks before overwriting)`;
			} else if (preview.canRevertFiles) {
				const keptAny = preview.files.some((f) => f.kept);
				codeHint = preview.files.length === 0
					? "no workspace file changes after this turn"
					: keptAny
						? `restores ${preview.files.length} file(s), keeping your edits`
						: `restores ${preview.files.length} file(s)`;
			} else if (preview.off) {
				codeHint = preview.off;
			}
		} catch {}
		const actionPick = await terminal.pickOverlay({
			title: `Turn #${idx + 1}: ${safeInlineText(targetMsg.text.replace(/\s+/g, " ").trim()).slice(0, 52)}`,
			items: [
				{ id: "both", label: "Rewind conversation & code", detail: codeHint },
				{ id: "conversation", label: "Rewind conversation only", detail: "keeps workspace files, restores prompt to draft" },
				{ id: "code", label: "Rewind code only", detail: codeHint },
				{ id: "fork", label: "Fork in new session", detail: "branch from this turn without touching current history" },
			],
			hint: "↑↓ choose action · Enter confirm · Esc cancel",
		});
		if (actionPick.kind !== "selected") return;
		try {
			if (actionPick.item.id === "fork") {
				const branched = await session.branch(idx);
				if (options.onResumeSession) {
					session = options.onResumeSession(branched.sessionDir);
					activeTool = null;
					attachments.clear();
				}
				printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Forked turn #${idx + 1} into session ${styleText(branched.sessionId, { fg: palette.accent, bold: true })}.`);
			} else {
				const mode = actionPick.item.id as "conversation" | "code" | "both";
				let result;
				try {
					result = await session.rewind(idx, mode, { requireEnd: false });
				} catch (err) {
					if (!(err instanceof HistoryActionError) || err.code !== "snapshot_conflict") throw err;
					const freshPreview = await session.rewindPreview(idx);
					if (!(await confirmOverwriteConflict(err.message))) {
						printRaw(`  ${styleText("Kept.", { fg: palette.dim })}`);
						refresh();
						return;
					}
					result = await session.rewind(idx, mode, {
						requireEnd: false,
						force: true,
						...(freshPreview.previewToken ? { expectedPreviewToken: freshPreview.previewToken } : {}),
					});
				}
				if (mode !== "code" && result.text.trim()) {
					terminal.insert(result.text);
				}
				const putBackHint = result.overwritten.length > 0 ? "; /undo right after puts your overwritten changes back" : "";
				const fileNote = mode !== "conversation" ? ` (${result.fileCount} file(s) restored${putBackHint})` : "";
				printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Rewound ${mode} to turn #${idx + 1}${fileNote}.`);
			}
		} catch (err) {
			printRaw(`  ${styleText("✕", { fg: palette.err, bold: true })} Backtrack failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		refresh();
	};

	// Upstream ui.py:1787-1789: session trust decided when the session began.
	const isProjectTrusted = (): boolean => {
		try {
			return readSessionConfig(session.sessionDir)["project_instructions"] !== false;
		} catch {
			return true;
		}
	};

	const discoveredMessageSpecs = (project = isProjectTrusted()): ReadonlyArray<{
		readonly cmd: string;
		readonly description: string;
		readonly autoSubmit: boolean;
	}> =>
		discoverSlashCommands({
			cwd: session.workdir,
			project,
			homeDir: session.homeDir,
			taken: TUI_UI_COMMAND_NAMES,
		}).map((command) => ({
			cmd: `/${command.name}`,
			description: command.kind === "skill" ? `${command.description} (skill)` : command.description,
			autoSubmit: false,
		}));

	let completionCatalog: {
		sessionDir: string;
		project: boolean;
		lastInput: number;
		commands: ReturnType<typeof discoveredMessageSpecs>;
	} | undefined;

	const expandUserSlashCommand = (trimmedText: string): string | null =>
		expandSlashCommand({
			cwd: session.workdir,
			text: trimmedText,
			project: isProjectTrusted(),
			homeDir: session.homeDir,
			taken: TUI_UI_COMMAND_NAMES,
		});

	const reportUnknownCommand = (cmd: string, trimmedRaw: string): void => {
		const allCommands = [...SLASH_SPECS.map((s) => s.cmd), ...discoveredMessageSpecs().map((s) => s.cmd)];
		const suggestion = closestCommand(cmd, allCommands);
		const hint = suggestion ? ` Did you mean ${suggestion}?` : "";
		printRaw(`  ${styleText("!", { fg: palette.warn, bold: true })} ${styleText(`No command ${cmd}.${hint} /help lists them.`, { fg: palette.warn })}`);
		if (terminal && !terminal.reader.line) terminal.insert(trimmedRaw);
	};

	const handleSlashCommand = async (rawLine: string): Promise<"continue" | "quit" | { readonly submitText: string }> => {
		const trimmedRaw = rawLine.trim();
		const firstSpace = trimmedRaw.search(/\s/);
		const rawCmd = firstSpace === -1 ? trimmedRaw : trimmedRaw.slice(0, firstSpace);
		const cmd = SLASH_ALIASES[rawCmd] ?? rawCmd;
		const arg = firstSpace === -1 ? "" : trimmedRaw.slice(firstSpace).trim();
		const write = (text: string) => print(text.replace(/\n$/, ""));
		switch (cmd) {
			case "/quit":
				return "quit";
			case "/help": {
				const groups = ["Core", "Model", "Workspace", "Conversation", "Session", "Setup"] as const;
				const lines: string[] = [];
				for (const g of groups) {
					const items = SLASH_SPECS.filter((s) => s.group === g);
					if (items.length === 0) continue;
					lines.push(styleText(`  ${g === "Core" ? "Core (shared with Desktop)" : g}`, { fg: palette.accent, bold: true }));
					for (const spec of items) {
						lines.push(`    ${styleText(spec.cmd.padEnd(16), { fg: palette.text, bold: true })} ${styleText(spec.description, { fg: palette.dim })}`);
					}
				}
				const messageCommands = discoveredMessageSpecs();
				if (messageCommands.length > 0) {
					lines.push(styleText("  Commands", { fg: palette.accent, bold: true }));
					for (const spec of messageCommands) {
						lines.push(`    ${styleText(spec.cmd.padEnd(16), { fg: palette.text, bold: true })} ${styleText(spec.description, { fg: palette.dim })}`);
					}
				}
				lines.push(styleText("  Shell & Shortcuts", { fg: palette.accent, bold: true }));
				lines.push(`    ${styleText("!cmd / !!cmd".padEnd(16), { fg: palette.shell, bold: true })} ${styleText("run shell (share with model / local only)", { fg: palette.dim })}`);
				lines.push(`    ${styleText("? / Alt+P / ^R".padEnd(16), { fg: palette.text, bold: true })} ${styleText("shortcuts / switch model / search history", { fg: palette.dim })}`);
				lines.push(`    ${styleText("^O / Alt+Q / ^G".padEnd(16), { fg: palette.text, bold: true })} ${styleText("tool output / quote message / edit in $EDITOR", { fg: palette.dim })}`);
				lines.push(`    ${styleText("Alt+S / /copy".padEnd(16), { fg: palette.text, bold: true })} ${styleText("mouse-select original text / copy reply or code", { fg: palette.dim })}`);
				printRaw(lines.join("\n"));
				return "continue";
			}
			case "/status": {
				const s = session.statusSnapshot();
				const effortText = sessionEffortDisplay(session);
				write(
					`Session ${s.sessionId} · turn ${s.turn} · ${s.provider} ${s.model}${effortText ? ` (${effortText})` : ""} · sandbox:${s.sandboxMode}\n` +
						`Tokens: in ${s.inputTokens.toLocaleString("en-US")} (cached ${s.cachedTokens.toLocaleString("en-US")}), out ${s.outputTokens.toLocaleString("en-US")}` +
						(s.costKnown ? ` · $${s.costUsd.toFixed(2)}` : " · cost unknown"),
				);
				return "continue";
			}
			case "/cancel":
				write("No turn is running.");
				return "continue";
			case "/queue":
				printPendingQueue();
				return "continue";
			case "/promote":
				write("No turn is running to promote a queued message into.");
				return "continue";
			case "/steer":
				if (arg.trim()) return { submitText: arg.trim() };
				write("Usage: /steer <message>");
				return "continue";
			case "/retract":
				handleRetractCommand(arg);
				return "continue";
			case "/history": {
				const md = session.exportMarkdown();
				if (terminal) printRaw(renderAssistantReply(md, palette, cols()));
				else write(md);
				return "continue";
			}
			case "/sessions": {
				const rows = arg === "--all"
					? allSessions(session.homeDir)
					: sessionsForCwd(session.workdir, { interactiveOnly: false, homeDir: session.homeDir });
				write(rows.length === 0 ? "No saved conversations." : rows.map((row) =>
					`${row.id}  ${row.title || "(untitled)"}${arg === "--all" ? `  ${row.cwd}` : ""}`,
				).join("\n"));
				return "continue";
			}
			case "/resume": {
				if (!options.onResumeSession) return "continue";
				if (!arg && terminal) {
					let showAll = false;
					const loadItems = (): OverlayPickerItem[] => {
						const rows = showAll
							? allSessions(session.homeDir)
							: sessionsForCwd(session.workdir, { interactiveOnly: false, homeDir: session.homeDir });
						return rows
							.filter((row) => row.path !== session.sessionDir)
							.map((row) => ({
								id: row.path,
								label: row.title || row.id,
								detail: `${row.id} · ${formatShortPath(row.cwd)}`,
								filterText: `${row.id} ${row.title} ${row.cwd}`,
							}));
					};
					const initial = loadItems();
					if (initial.length === 0) {
						showAll = true;
					}
					const items = loadItems();
					if (items.length === 0) {
						write("No saved conversations found.");
						return "continue";
					}
					const picked = await terminal.pickOverlay({
						title: showAll ? "Resume session (all folders)" : "Resume session (this folder)",
						items,
						hint: "↑↓ move · Enter resume · Ctrl+A all folders · Ctrl+R rename · Ctrl+D trash · Esc cancel",
						onExtraKey: (key, highlighted) => {
							if (key.ctrl && key.name === "a") {
								showAll = !showAll;
								return {
									refreshItems: loadItems(),
									title: showAll ? "Resume session (all folders)" : "Resume session (this folder)",
								};
							}
							if (key.ctrl && key.name === "d" && highlighted) {
								void trashSession(highlighted.id, session.homeDir).catch(() => {});
								return {
									refreshItems: loadItems().filter((it) => it.id !== highlighted.id),
									title: showAll ? "Resume session (all folders)" : "Resume session (this folder)",
								};
							}
							if (key.ctrl && key.name === "r" && highlighted) {
								return { closeWith: `rename:${highlighted.id}` };
							}
							return null;
						},
					});
					if (picked.kind === "custom" && picked.value.startsWith("rename:")) {
						const targetDir = picked.value.slice(7);
						const { value, aborted } = await runSubpromptSession("New title> ", () => readSubpromptLine());
						const nextTitle = (value ?? "").trim();
						if (!aborted && nextTitle) {
							setSessionTitle(targetDir, nextTitle);
							printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Renamed ${basename(targetDir)} to ${nextTitle}.`);
						}
						refresh();
						return "continue";
					}
					if (picked.kind !== "selected") return "continue";
					session = options.onResumeSession(picked.item.id);
					activeTool = null;
					attachments.clear();
					showSession(true);
					refresh();
					return "continue";
				}
				const path = arg ? findSession(arg, session.homeDir) : sessionsForCwd(session.workdir, {
					homeDir: session.homeDir,
				}).find((row) => row.path !== session.sessionDir)?.path;
				if (!path) {
					write("No single saved conversation matches. Use /sessions --all to find its ID.");
					return "continue";
				}
				session = options.onResumeSession(path);
				activeTool = null;
				attachments.clear();
				showSession(true);
				refresh();
				return "continue";
			}
			case "/model": {
				if (!arg) {
					if (terminal) {
						await openInteractiveModelPicker();
						return "continue";
					}
					await session.editSession(() => {});
					write(`Current model: ${session.agent.cfg.model} (${session.agent.cfg.provider})`);
					return "continue";
				}
				await switchModelSlug(arg);
				printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} ${styleText(`Switched model to ${session.agent.cfg.model}`, { fg: palette.accent, bold: true })} (${session.agent.cfg.provider}).`);
				return "continue";
			}
			case "/effort": {
				const sessionCfg = readSessionConfig(session.sessionDir);
				const offered = modelEfforts(
					{ ...sessionCfg, provider: session.agent.cfg.provider, api_base: session.agent.cfg.api_base, model: session.agent.cfg.model },
					session.agent.cfg.model,
					session.homeDir,
				);
				if (offered.length === 0) {
					write(`The reasoning effort of ${session.agent.cfg.model} cannot be set.`);
					return "continue";
				}
				if (!arg && terminal) {
					const current = session.agent.cfg.reasoning_effort === "off" ? "none" : session.agent.cfg.reasoning_effort;
					const picked = await terminal.pickOverlay({
						title: "Reasoning effort",
						items: offered.map((lvl) => ({ id: lvl, label: effortLabel(lvl, offered), active: lvl === current })),
					});
					if (picked.kind !== "selected") return "continue";
					const chosen = picked.item.id as ReasoningEffort;
					await session.editSession((edit) => edit.setReasoningEffort(chosen));
					if (sessionMatchesActiveConnection(readSessionConfig(session.sessionDir), undefined, session.homeDir)) {
						await saveSetting("reasoning_effort", chosen, session.homeDir);
					}
					printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} ${styleText(`Reasoning effort set to ${effortLabel(chosen, offered)}.`, { fg: palette.accent, bold: true })}`);
					return "continue";
				}
				if (!arg) {
					await session.editSession(() => {});
					write(`Current effort: ${effortLabel(session.agent.cfg.reasoning_effort, offered)}. Options: ${effortsText(offered)}`);
					return "continue";
				}
				const effort = normalizeEffortInput(arg, offered);
				if (!effort || !offered.includes(effort)) {
					await session.editSession(() => {});
					write(`${session.agent.cfg.model} takes the effort ${effortsText(offered)}.`);
					return "continue";
				}
				await session.editSession((edit) => edit.setReasoningEffort(effort));
				if (sessionMatchesActiveConnection(readSessionConfig(session.sessionDir), undefined, session.homeDir)) {
					await saveSetting("reasoning_effort", effort, session.homeDir);
				}
				printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} ${styleText(`Reasoning effort set to ${effortLabel(effort, offered)}.`, { fg: palette.accent, bold: true })}`);
				return "continue";
			}
			case "/thinking": {
				if (!arg && terminal) {
					const picked = await terminal.pickOverlay({
						title: "Reasoning summaries",
						items: [
							{ id: "on", label: "Show reasoning summaries", active: showThinking },
							{ id: "off", label: "Hide reasoning summaries", active: !showThinking },
						],
					});
					if (picked.kind !== "selected") return "continue";
					showThinking = picked.item.id === "on";
				} else if (arg === "on" || arg === "full" || arg === "off") {
					showThinking = arg !== "off";
				} else {
					showThinking = !showThinking;
				}
				await saveSetting("thinking", showThinking, session.homeDir);
				printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Reasoning summaries ${showThinking ? "shown" : "hidden"}.`);
				return "continue";
			}
			case "/theme": {
				const modes = ["auto", "dark", "light"] as const;
				let nextMode: "auto" | "dark" | "light" | null = null;
				if (arg === "auto" || arg === "dark" || arg === "light") {
					nextMode = arg;
				} else if (terminal) {
					const picked = await terminal.pickOverlay({
						title: "Terminal theme",
						items: modes.map((m) => ({
							id: m,
							label: m,
							detail: m === "auto" ? "detect terminal background" : `${m} palette`,
							active: m === (loadSettings(session.homeDir)["theme"] ?? "auto"),
						})),
					});
					if (picked.kind === "selected") nextMode = picked.item.id as "auto" | "dark" | "light";
				}
				if (!nextMode) return "continue";
				await saveSetting("theme", nextMode, session.homeDir);
				palette = TUI_PALETTES[nextMode === "auto" ? detectedTerminalMode : nextMode];
				terminal?.setPalette(palette);
				printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Theme set to ${nextMode} (${palette.mode}).`);
				return "continue";
			}
			case "/login": {
				await openInteractiveLogin();
				return "continue";
			}
			case "/settings": {
				const snap = session.statusSnapshot();
				const saved = loadSettings(session.homeDir);
				const savedTheme = String(saved["theme"] ?? "auto");
				const savedLang = saved["language"] === "zh-CN" ? "zh-CN" : "en";
				const effortText = sessionEffortDisplay(session);
				if (!terminal) {
					write(
						`Settings · model: ${snap.model}${effortText ? ` (${effortText})` : ""} · theme: ${savedTheme} · language: ${savedLang} · tools: ${toolVisibility} · sandbox: ${snap.sandboxMode}\n` +
							"Configure via /model, /effort, /theme, /tools, /login, or /status.",
					);
					return "continue";
				}
				const picked = await terminal.pickOverlay({
					title: "Settings",
					items: [
						{ id: "/model", label: "Model & effort", detail: effortText ? `${snap.model} · ${effortText}` : snap.model },
						{ id: "/tools", label: "Tool calls in chat", detail: TOOL_LABELS[toolVisibility] },
						{ id: "/theme", label: "Theme", detail: `${savedTheme} (${palette.mode})` },
						{ id: "__language__", label: "Language (shared with Desktop & Web)", detail: savedLang === "zh-CN" ? "简体中文 (zh-CN)" : "English (en)" },
						{ id: "/login", label: "Provider credentials", detail: snap.provider },
						{ id: "/status", label: "Session status & usage", detail: snap.sessionId },
					],
				});
				if (picked.kind === "selected") {
					if (picked.item.id === "__language__") {
						const langPick = await terminal.pickOverlay({
							title: "Interface language (shared with Desktop & Web)",
							items: [
								{ id: "en", label: "English", detail: "en", active: savedLang === "en" },
								{ id: "zh-CN", label: "简体中文", detail: "zh-CN", active: savedLang === "zh-CN" },
							],
						});
						if (langPick.kind === "selected") {
							await saveSetting("language", langPick.item.id, session.homeDir);
							printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Language set to ${langPick.item.label} (${langPick.item.id}).`);
						}
						return "continue";
					}
					return await handleSlashCommand(picked.item.id);
				}
				return "continue";
			}
			case "/tools": {
				const optionsList: readonly { readonly id: ToolVisibilityMode; readonly label: string; readonly detail: string }[] = [
					{ id: "show_all", label: TOOL_LABELS.show_all, detail: "show every tool step and result" },
					{ id: "hide_successful", label: TOOL_LABELS.hide_successful, detail: "keep running and failed commands only" },
					{ id: "hide_all", label: TOOL_LABELS.hide_all, detail: "fold tool execution into Worked for summary" },
					{ id: "zen", label: TOOL_LABELS.zen, detail: "final replies and errors only" },
				];
				let chosen: ToolVisibilityMode | null = arg ? parseToolMode(arg) : null;
				if (!chosen && !arg && terminal) {
					const picked = await terminal.pickOverlay({
						title: "Tool calls in chat (shared with Desktop)",
						items: optionsList.map((o) => ({ ...o, active: o.id === toolVisibility })),
					});
					if (picked.kind === "selected") chosen = picked.item.id as ToolVisibilityMode;
				}
				if (!chosen) {
					write(`Current tool visibility: ${toolVisibility} (${TOOL_LABELS[toolVisibility]}). Options: show_all, hide_successful, hide_all, zen`);
					return "continue";
				}
				toolVisibility = chosen;
				await saveSetting("tool_visibility", chosen, session.homeDir);
				printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} ${styleText(`Tool visibility set to ${chosen} (${TOOL_LABELS[chosen]}).`, { fg: palette.accent, bold: true })}`);
				return "continue";
			}
			case "/rewind": {
				if (terminal) {
					await openInteractiveRewind();
					return "continue";
				}
				write("Interactive /rewind requires a TTY. Use /undo to revert the last checkpoint.");
				return "continue";
			}
			case "/copy": {
				if (arg === "select" || arg === "mouse") {
					await openInteractiveSelection();
					return "continue";
				}
				const replies = readAssistantReplies(session.sessionDir);
				if (replies.length === 0) {
					if (!arg && terminal && readSelectableSessionEntries(session.sessionDir, activeTool).length > 0) {
						const picked = await terminal.pickOverlay({
							title: "Copy conversation text to clipboard",
							items: [
								{
									id: "__select__",
									label: "Select text with mouse (source-aware)",
									detail: "drag across prompts, replies & tool output · Alt+S",
									filterText: "select mouse drag source copy",
								},
							],
							hint: "Enter open selection viewport · Esc cancel",
						});
						if (picked.kind === "selected" && picked.item.id === "__select__") {
							await openInteractiveSelection();
						}
						return "continue";
					}
					write("No assistant reply to copy yet.");
					return "continue";
				}
				let textToCopy: string | null = null;
				if (!arg && terminal) {
					const blocks = extractAllCodeBlocks(replies);
					const copyMap = new Map<string, string>();
					const items: OverlayPickerItem[] = [
						{
							id: "__select__",
							label: "Select text with mouse (source-aware)",
							detail: "drag across prompts, replies & tool output · Alt+S",
							filterText: "select mouse drag source copy",
						},
					];
					for (let i = replies.length - 1; i >= 0; i -= 1) {
						const r = replies[i]!;
						const id = `reply:${i}`;
						copyMap.set(id, r);
						const preview = safeInlineText(r.replace(/\s+/g, " ").trim()).slice(0, 64);
						items.push({
							id,
							label: `Reply #${i + 1}  ${preview}`,
							detail: `${r.split("\n").length} lines · ${r.length} chars`,
							filterText: r,
						});
					}
					blocks.forEach((b, idx) => {
						const id = `code:${idx}`;
						copyMap.set(id, b.code);
						const first = safeInlineText((b.code.split("\n")[0] ?? "").trim()).slice(0, 56);
						items.push({
							id,
							label: `[${b.lang}] ${first}`,
							detail: `from reply #${b.replyIndex} · ${b.code.split("\n").length} lines`,
							filterText: `${b.lang} ${b.code}`,
						});
					});
					const picked = await terminal.pickOverlay({
						title: "Copy reply or code block to clipboard",
						items,
						hint: "↑↓ move · type to filter · Enter copy/select · Esc cancel",
					});
					if (picked.kind !== "selected") return "continue";
					if (picked.item.id === "__select__") {
						await openInteractiveSelection();
						return "continue";
					}
					textToCopy = copyMap.get(picked.item.id) ?? null;
				} else if (arg === "code") {
					for (let i = replies.length - 1; i >= 0; i -= 1) {
						const code = extractLastCodeBlock(replies[i]!);
						if (code !== null) {
							textToCopy = code;
							break;
						}
					}
					if (textToCopy === null) {
						write("No fenced code block found in recent replies.");
						return "continue";
					}
				} else if (arg && /^\d+$/.test(arg)) {
					const n = Number(arg);
					textToCopy = replies[replies.length - n] ?? null;
					if (!textToCopy) {
						write(`Only ${replies.length} reply(s) in this session.`);
						return "continue";
					}
				} else {
					textToCopy = replies.at(-1) ?? null;
				}
				if (textToCopy && copyToClipboard(textToCopy, ttyOutput ?? undefined)) {
					printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Copied ${textToCopy.length} chars to clipboard.`);
				} else {
					write("Could not copy to clipboard.");
				}
				return "continue";
			}
			case "/undo": {
				await runInteractiveUndo(arg || undefined);
				return "continue";
			}
			case "/diff": {
				try {
					const wantsPicker = arg === "pick";
					const d = arg === "all" ? await session.diffScope({ kind: "session" }) : await session.diff(wantsPicker ? undefined : (arg || undefined));
					if (!d || d.files.length === 0) {
						write(arg === "all" ? "No file changes since session start." : "No file changes since the last message.");
					} else if (!terminal || (!wantsPicker && (Boolean(arg) || d.files.length === 1))) {
						if (terminal) {
							printRaw(`${styleText(`${d.files.length} file(s) changed:`, { fg: palette.accent, bold: true })}\n${renderColoredDiff(d.patch, palette, cols())}`);
						} else {
							write(`${d.files.length} file(s) changed:\n${d.patch}`);
						}
					} else {
						let activeDiff = d;
						let reviewing = true;
						while (reviewing) {
							const items = [
								...activeDiff.files.map((f) => ({
									id: `file:${f.path}`,
									label: `[${f.status}] ${f.path}`,
									detail: f.binary ? "binary" : `+${f.added} -${f.deleted}`,
								})),
								{ id: "all", label: "Show full combined diff", detail: `${activeDiff.files.length} file(s)` },
								{ id: "session", label: "Show all changes since session start", detail: "session scope" },
								{ id: "undo", label: "Undo last turn changes", detail: "restore checkpoint" },
							];
							const picked = await terminal.pickOverlay({
								title: `Changed files (${activeDiff.files.length}) · Enter inspects · Esc returns`,
								items,
							});
							if (picked.kind !== "selected") {
								reviewing = false;
								break;
							}
							const id = picked.item.id;
							if (id === "all") {
								printRaw(`${styleText(`${activeDiff.files.length} file(s) changed:`, { fg: palette.accent, bold: true })}\n${renderColoredDiff(activeDiff.patch, palette, cols())}`);
								continue;
							}
							if (id === "session") {
								const full = await session.diffScope({ kind: "session" });
								if (!full || full.files.length === 0) {
									write("No file changes since session start.");
								} else {
									activeDiff = full;
									printRaw(`${styleText(`${full.files.length} file(s) changed since session start:`, { fg: palette.accent, bold: true })}\n${renderColoredDiff(full.patch, palette, cols())}`);
								}
								continue;
							}
							if (id === "undo") {
								return await handleSlashCommand("/undo");
							}
							if (id.startsWith("file:")) {
								const targetPath = id.slice(5);
								const single = await session.diff(targetPath);
								if (!single || !single.patch.trim()) {
									write(`No textual diff for ${targetPath}.`);
								} else {
									printRaw(`${styleText(targetPath, { fg: palette.accent, bold: true })}\n${renderColoredDiff(single.patch, palette, cols())}`);
								}
							}
						}
					}
				} catch (err) {
					write(`Diff failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				return "continue";
			}
			case "/fork": {
				if (session.agent.items.length === 0) {
					write("Nothing to fork yet.");
					return "continue";
				}
				const prevId = session.statusSnapshot().sessionId;
				const forkedDir = session.fork();
				if (options.onResumeSession) {
					session = options.onResumeSession(forkedDir);
					activeTool = null;
					attachments.clear();
					showSession(true);
					printRaw(
						`  ${styleText("✓", { fg: palette.ok, bold: true })} Forked into ${basename(forkedDir)}; the conversation goes on here. ${prevId} is kept as it was.`,
					);
				} else {
					printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Forked into ${basename(forkedDir)} (${forkedDir}).`);
				}
				refresh();
				return "continue";
			}
			case "/rename": {
				let nextTitle = arg.trim();
				if (!nextTitle && terminal) {
					const { value, aborted } = await runSubpromptSession("Session title> ", () => readSubpromptLine());
					if (aborted) return "continue";
					nextTitle = (value ?? "").trim();
				}
				if (!nextTitle) {
					write("Usage: /rename <title>");
					return "continue";
				}
				setSessionTitle(session.sessionDir, nextTitle);
				printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Renamed session to ${nextTitle}.`);
				refresh();
				return "continue";
			}
			case "/usage": {
				const st = session.statusSnapshot();
				const cost = st.costKnown ? `$${st.costUsd.toFixed(4)}` : "unknown";
				const ctxPct = st.contextWindow && st.lastContextTokens
					? ` (${Math.round((st.lastContextTokens / st.contextWindow) * 100)}% of ${st.contextWindow.toLocaleString("en-US")})`
					: "";
				write(
					`Session ${st.sessionId}: ${st.turn} turn(s), ` +
					`input ${st.inputTokens.toLocaleString("en-US")} (cached ${st.cachedTokens.toLocaleString("en-US")}), ` +
					`output ${st.outputTokens.toLocaleString("en-US")}, cost ${cost}${ctxPct}.`,
				);
				return "continue";
			}
			case "/logout": {
				const target = arg.trim().toLowerCase() || "chatgpt";
				const store = new AuthStore(session.homeDir);
				if (target === "copilot") {
					try {
						const removed = await copilotLogout(session.homeDir);
						write(removed ? "Signed out of GitHub Copilot." : "Not signed in to GitHub Copilot.");
					} catch (err) {
						write(`Copilot logout failed: ${err instanceof Error ? err.message : String(err)}`);
					}
					return "continue";
				}
				if (target === "chatgpt") {
					const res = await logoutChatGpt(store);
					if (!res.signedIn) write("Not signed in with ChatGPT.");
					else write(res.revoked ? "Signed out and revoked the ChatGPT session." : "Signed out locally (could not confirm remote token revocation).");
					return "continue";
				}
				const preset = SERVICES[target];
				const envName = preset?.api_key_env ?? (target.toUpperCase().includes("KEY") || target.toUpperCase().includes("TOKEN") ? target : null);
				if (!envName) {
					write(`Unknown service ${JSON.stringify(target)}. Use /logout [chatgpt|copilot|<service>].`);
					return "continue";
				}
				const removed = await store.setApiKey(envName, null);
				write(removed ? `Removed saved ${envName}.` : `No saved key for ${envName}.`);
				return "continue";
			}
			case "/context": {
				const editor = process.env["VISUAL"] || process.env["EDITOR"] || (process.platform === "win32" ? "" : "vi");
				const transcriptPath = join(session.sessionDir, "transcript.json");
				if (!editor) {
					write(`Transcript path: ${transcriptPath} (set $EDITOR to open directly)`);
					return "continue";
				}
				const beforeHash = existsSync(transcriptPath)
					? createHash("sha256").update(readFileSync(transcriptPath)).digest("hex")
					: "";
				await session.editSession(async () => {
					const openEditor = () => openTranscriptEditor(editor, transcriptPath);
					if (terminal) await terminal.withTerminal(openEditor);
					else await openEditor();
				});
				const afterHash = existsSync(transcriptPath)
					? createHash("sha256").update(readFileSync(transcriptPath)).digest("hex")
					: "";
				write(
					beforeHash !== afterHash
						? "Transcript edits are read with the next message."
						: "No changes made to transcript.json.",
				);
				return "continue";
			}
			case "/skills": {
				const skills = discoverSkills(session.workdir, {
					project: isProjectTrusted(),
					homeDir: session.homeDir,
				});
				if (skills.length === 0) write("No skills discovered.");
				else {
					for (const sk of skills) write(`- ${sk.name}: ${sk.description} (${sk.path})`);
				}
				return "continue";
			}
			case "/mcp": {
				const servers = configuredMcpServers(loadSettings(session.homeDir));
				const names = Object.keys(servers);
				if (names.length === 0) write("No MCP servers configured.");
				else write(`MCP servers: ${names.join(", ")}`);
				return "continue";
			}
			case "/export": {
				const isHtml = arg.toLowerCase().endsWith(".html") || arg.toLowerCase().endsWith(".htm");
				const content = isHtml ? session.exportHtml() : session.exportMarkdown();
				if (arg) {
					writeFileSync(arg, content, "utf8");
					write(`Exported session to ${arg}.`);
				} else {
					write(content);
				}
				return "continue";
			}
			case "/files": {
				const { value: chosen, aborted } = await runSubpromptSession("files> ", (signal) =>
					runFilesBrowser({
						getSession: () => session,
						initialArg: arg,
						print: (line) => { if (!signal.aborted) write(line); },
						readLine: readSubpromptLine,
						setSubprompt: (label) => { if (!signal.aborted) terminal?.setSubprompt(label); },
						signal,
						canInsert: Boolean(terminal),
						onViewChange: (view) => terminal?.setSubpromptPicker(view),
					}),
				);
				if (chosen && !aborted) {
					if (terminal) {
						const { line, cursor } = terminal.reader;
						const before = line.slice(0, cursor);
						const after = line.slice(cursor);
						if (before.length > 0 && !/\s$/.test(before)) terminal.insert(" ");
						terminal.insert(chosen, 0, { plainRef: true });
						if (after.length > 0 && !/^\s/.test(after)) terminal.insert(" ");
						write(`Inserted path into draft (not sent): ${safeInlineText(chosen)}`);
					} else {
						write(`Selected path (not inserted — non-TTY): ${safeInlineText(chosen)}`);
					}
				}
				return "continue";
			}
			case "/quote": {
				const { value: chosen, aborted } = await runSubpromptSession("quote> ", (signal) =>
					runQuoteBrowser({
						getSession: () => session,
						initialArg: arg,
						print: (line) => { if (!signal.aborted) write(line); },
						readLine: readSubpromptLine,
						setSubprompt: (label) => { if (!signal.aborted) terminal?.setSubprompt(label); },
						signal,
						canInsert: Boolean(terminal),
						onViewChange: (view) => terminal?.setSubpromptPicker(view),
						getHighlightedChoice: () => terminal?.activeSubpromptChoice() ?? null,
					}),
				);
				if (chosen && !aborted && session.sessionDir === chosen.sessionDir) {
					if (terminal) {
						terminal.prependBlock(chosen.blockText, [
							{ start: 0, end: chosen.blockText.length, text: chosen.blockText },
						]);
						const list = quoteOriginsBySession.get(chosen.sessionDir) ?? [];
						list.push(chosen);
						quoteOriginsBySession.set(chosen.sessionDir, list);
						const roleLabel = chosen.role === "assistant" ? "Reply" : "Question";
						write(
							`Inserted quote into draft (not sent): #${chosen.messageIndex} [${roleLabel}], ${chosen.rangeLabel} · session ${chosen.sessionId}`,
						);
					} else {
						write(`Confirmed quote (not inserted — non-TTY):\n${chosen.blockText}`);
					}
				}
				return "continue";
			}
			case "/instructions": {
				if (!arg) {
					write(await formatInstructionsSummary(session));
					return "continue";
				}
				if (arg === "edit") {
					const editor = process.env["VISUAL"] || process.env["EDITOR"];
					await editWorkspaceInstructionRule({
						getSession: () => session,
						editor,
						print: write,
						...(terminal ? { withTerminal: <T>(run: () => Promise<T>) => terminal.withTerminal(run) } : {}),
					});
					return "continue";
				}
				write("Usage: /instructions [edit]");
				return "continue";
			}
			case "/new": {
				if (options.onNewSession) {
					session = options.onNewSession(session.workdir);
					activeTool = null;
					attachments.clear();
					printRaw(`  ${styleText("✓", { fg: palette.ok, bold: true })} Started new session ${basename(session.sessionDir)}.`);
					refresh();
				}
				return "continue";
			}
			default: {
				// Upstream ui.py:1715-1725: expand /init, /review, user commands, and skills via usercommands.
				if (/^\/[a-z0-9][a-z0-9_-]*$/.test(cmd)) {
					const expanded = expandUserSlashCommand(trimmedRaw);
					if (expanded !== null) {
						return { submitText: expanded };
					}
				}
				if (/^\/[a-z0-9_-]+$/.test(cmd)) {
					reportUnknownCommand(cmd, trimmedRaw);
					return "continue";
				}
				return { submitText: rawLine };
			}
		}
	};

	const abortUserShell = (): void => {
		userShell?.abort();
	};
	const awaitActiveShell = async (): Promise<void> => {
		if (activeShellPromise) await activeShellPromise;
	};
	const stopTurn = () => {
		if (inSubprompt) { cancelSubprompt(); return; }
		if (userShell) { userShell.abort(); return; }
		if (turnState === "running") {
			turnState = "stopping";
			session.cancel();
			refresh();
		}
	};
	let lastIdleSigIntMs = 0;
	const onSigInt = () => {
		if (terminal?.suspended) return;
		if (inSubprompt) {
			cancelSubprompt();
			return;
		}
		if (turnState !== "idle" || userShell) {
			lastIdleSigIntMs = 0;
			stopTurn();
			return;
		}
		if (terminal) {
			if (terminal.clearDraftIfNonEmpty()) {
				lastIdleSigIntMs = 0;
				terminal.flash("Cleared input · press Ctrl+C again to exit");
				return;
			}
			const now = Date.now();
			if (now - lastIdleSigIntMs > 2000) {
				lastIdleSigIntMs = now;
				terminal.flash("Press Ctrl+C again to exit (or /quit)");
				return;
			}
		}
		rl.close();
	};
	process.on("SIGINT", onSigInt);
	rl.on("SIGINT", onSigInt);
	terminal?.onEscape(() => {
		if (inSubprompt) {
			cancelSubprompt();
			return;
		}
		stopTurn();
	});

	const queueNext = (draft: DraftInput) => {
		if (editingPending) {
			processLine(draft);
			return;
		}
		if (turnState === "stopping") { returnDraft(draft); return; }
		if (turnState === "idle") {
			const shiftedRefs = draft.plainRefs.map((span) => ({
				start: span.start + 7,
				end: span.end + 7,
				text: span.text,
			}));
			processLine(plainDraft("/queue " + draft.text, shiftedRefs));
			return;
		}
		const message = makeMessage(draft);
		const seq = ++sequence;
		nextTurns.push({ ...message, id: `q-${seq}`, plainRefs: draft.plainRefs, sequence: seq });
		printRaw(
			`${styleText(THREAD_BRANCH, { fg: palette.rule })}${styleText("↳ ", { fg: palette.accent })}${styleText(`[next turn #${nextTurns.length} · ${session.statusSnapshot().sessionId}] Queued for next turn: ${draft.text}`, { fg: palette.dim })}`,
		);
		refresh();
	};

	terminal?.setActions({
		isBusy: () => turnState !== "idle" || userShell !== null,
		withdraw: () => {
			if (editingPending) return null;
			const returned = getReturned();
			if (returned.length) return returned.pop()!;
			const last = nextTurns.at(-1);
			const waiting = steering.at(-1);
			if (last && (!waiting || last.sequence > waiting.sequence)) {
				nextTurns.pop();
				print("Next turn taken back.");
				refresh();
				return plainDraft(last.text, last.plainRefs);
			}
			if (waiting && session.agent.unqueueMessage(waiting.text, waiting.id)) {
				steering.pop();
				print("Pending message taken back.");
				refresh();
				return plainDraft(waiting.rawText ?? waiting.text, waiting.plainRefs);
			}
			if (waiting) {
				print("The model is already receiving that message.");
				return "";
			}
			return null;
		},
		editPending: (currentDraft) => {
			const target = listPendingEntries().at(-1);
			if (!target) return null;
			const stashed = editingPending ? editingPending.stashed : currentDraft;
			editingPending = {
				id: target.item.id,
				kind: target.kind,
				stashed,
			};
			refresh();
			return plainDraft(target.item.rawText ?? target.item.text, target.item.plainRefs);
		},
		cancelEditPending: () => {
			if (!editingPending) return null;
			const stashed = editingPending.stashed;
			editingPending = null;
			refresh();
			return stashed;
		},
		clipboard: () => attachments.fromClipboard(session.agent.cfg.image_max_bytes),
		paste: (text) => attachments.fromPaste(text, session.workdir, session.agent.cfg.image_max_bytes),
		complete: (word): readonly MenuCandidate[] => {
			if (!word.startsWith("@")) {
				const q = word.toLowerCase();
				const project = isProjectTrusted();
				const now = Date.now();
				if (
					!completionCatalog || word === "/" ||
					completionCatalog.sessionDir !== session.sessionDir || completionCatalog.project !== project ||
					now - completionCatalog.lastInput > 1000
				) {
					const commands = discoveredMessageSpecs(project);
					completionCatalog = { sessionDir: session.sessionDir, project, commands, lastInput: Date.now() };
				} else {
					completionCatalog.lastInput = now;
				}
				const allSpecs = [...SLASH_SPECS, ...completionCatalog.commands];
				const starts = allSpecs.filter((s) => s.cmd.startsWith(q));
				const contains = q.length > 1
					? allSpecs.filter((s) => !s.cmd.startsWith(q) && (s.cmd.includes(q.slice(1)) || s.description.toLowerCase().includes(q.slice(1))))
					: [];
				return [...starts, ...contains].map((s) => ({
					insert: s.cmd,
					label: s.cmd,
					description: s.description,
					isFile: false,
					autoSubmit: s.autoSubmit,
				}));
			}
			try {
				const ws = resolveSessionWorkspace(session);
				return projectCompletions(ws.cwd, word.slice(1)).map((name) => ({
					insert: `@${name}`,
					label: name,
					description: name.endsWith("/") ? "folder" : "file",
					isFile: true,
				}));
			} catch {
				return [];
			}
		},
		queueNext: (line, plainRefs) => {
			const draft = plainDraft(line, plainRefs);
			try { queueNext(draft); } catch (error) { print(String(error)); returnDraft(draft); }
		},
		toggleToolOutput: () => {
			if (closed || inSubprompt || userShell) return;
			fullToolOutput = !fullToolOutput;
			const snapId = session.statusSnapshot().sessionId;
			const records = readSessionToolExecutions(session.sessionDir, activeTool);
			print(
				fullToolOutput
					? formatExpandedToolsDump(snapId, records)
					: formatCollapsedToolsSummary(snapId, records),
			);
			refresh();
		},
		openQuote: () => {
			if (closed || inSubprompt || inSelectionViewport || turnState !== "idle" || userShell || !lineWaiter) return;
			processLine(plainDraft("/quote"));
			inSubprompt = true;
			subpromptQueue.length = 0;
			subpromptAbort = new AbortController();
			terminal?.setSubprompt("quote> ");
		},
		openSelect: () => {
			if (closed || inSubprompt || inSelectionViewport || turnState !== "idle" || userShell || !lineWaiter) return;
			void openInteractiveSelection();
		},
		openModelPicker: () => {
			if (closed || inSubprompt || inSelectionViewport || turnState !== "idle" || userShell || !lineWaiter) return;
			processLine(plainDraft("/model"));
		},
		openRewindPicker: () => {
			if (closed || inSubprompt || inSelectionViewport || turnState !== "idle" || userShell || !lineWaiter) return;
			void openInteractiveRewind();
		},
	});

	const queueSteeringDraft = (draft: DraftInput, expandedText?: string): void => {
		if (turnState === "stopping") { returnDraft(draft); return; }
		try {
			// Upstream agent.py:827-834 & agent.ts:508-514: core queueMessage supports images while a turn runs.
			const message = makeMessage(expandedText === undefined ? draft : plainDraft(expandedText));
			const seq = ++sequence;
			const id = `q-${seq}`;
			session.queueFollowUp(message.text, message.images, id);
			steering.push({
				...message,
				id,
				plainRefs: draft.plainRefs,
				sequence: seq,
				...(expandedText !== undefined ? { rawText: draft.text } : {}),
			});
			printRaw(
				`${styleText(THREAD_BRANCH, { fg: palette.rule })}${styleText("↳ ", { fg: palette.accent })}${styleText(`[current turn · ${session.statusSnapshot().sessionId}] Queued: ${draft.text}`, { fg: palette.dim })}`,
			);
			refresh();
		} catch (error) { print(String(error)); returnDraft(draft); }
	};

	const runShellCommand = async (rawTrimmed: string, midTurn: boolean): Promise<void> => {
		const share = !rawTrimmed.startsWith("!!");
		const shellCmd = rawTrimmed.slice(share ? 1 : 2).trim();
		if (!shellCmd) return;
		if (userShell) {
			print("A shell command is already running. Stop it before starting another.");
			return;
		}
		const controller = new AbortController();
		userShell = controller;
		if (!midTurn) turnStartedMs = Date.now();
		startPulse();
		const runShell = async () => {
			if (!midTurn) {
				activityText = "Running " + shellCmd.split("\n")[0]!.slice(0, 48);
				refresh();
			}
			const result = await runUserShell(
				shellCmd,
				session.workdir,
				session.agent.cfg.tool_output_max_chars,
				controller.signal,
				(tail) => {
					if (!midTurn) {
						preview = tail;
						refresh();
					}
				},
			);
			// Upstream control.py:817-818: stopped `!` commands append "\n[stopped]" and still share output.
			const stopped = controller.signal.aborted || result.exitCode < 0;
			return { output: result.output, exitCode: result.exitCode, stopped };
		};
		try {
			let result: { readonly output: string; readonly exitCode: number; readonly stopped: boolean };
			let deliveredMidTurn = false;
			if (!midTurn && share) {
				result = await session.editSession(async (edit) => {
					const executed = await runShell();
					edit.addSharedShellOutput(shellCmd, executed.output, executed.exitCode, { stopped: executed.stopped });
					return executed;
				});
			} else {
				result = await runShell();
				if (share) {
					// Upstream control.py:820-825: FreehandSession.addSharedShellOutput formats and queues while busy.
					deliveredMidTurn = turnState !== "idle";
					await session.addSharedShellOutput(shellCmd, result.output, result.exitCode, { stopped: result.stopped });
				}
			}
			const displayOutput = result.stopped ? `${result.output}\n[stopped]` : result.output;
			const exitStyled = result.exitCode === 0
				? styleText(`[exit 0]`, { fg: palette.ok })
				: styleText(`[exit ${result.exitCode}]`, { fg: palette.err, bold: true });
			printRaw(
				`${styleText(share ? "! " : "!! ", { fg: palette.shell, bold: true })}${styleText(shellCmd, { fg: palette.text })}\n${terminalText(displayOutput.trimEnd())}\n${exitStyled}` +
					(share
						? `\n${styleText(
								deliveredMidTurn ? "(shared command output at model's next step)" : "(shared command output with transcript)",
								{ fg: palette.dim },
							)}`
						: ""),
			);
		} catch (error) {
			if (!midTurn && share && error instanceof SessionBusyError) {
				print(`Command output was not shared. ${error.message}`);
			} else {
				print(error instanceof Error ? error.message : String(error));
			}
		} finally {
			userShell = null;
			if (turnState === "idle") {
				stopPulse();
				activityText = "";
				preview = "";
			}
			refresh();
		}
	};

	try {
		processLine = (draft) => {
			if (inSubprompt) {
				if (subpromptAbort?.signal.aborted) return;
				if (subpromptWaiter) {
					const w = subpromptWaiter;
					subpromptWaiter = null;
					w(draft.text);
				} else if (process.stdin.isTTY) {
					subpromptQueue.push(draft.text);
				} else {
					lineQueue.push(draft);
				}
				return;
			}
			if (editingPending) {
				if (!draft.text.trim()) {
					print("Pending message cannot be empty. Press Esc to cancel.");
					terminal?.replaceDraft(draft);
					refresh();
					return;
				}
				const current = editingPending;
				editingPending = null;
				if (current.kind === "next") {
					const idx = nextTurns.findIndex((item) => item.id === current.id);
					if (idx < 0) {
						print("That message already started; kept your edited text in the composer.");
						if (current.stashed.text) getReturned().push(current.stashed);
						terminal?.replaceDraft(draft);
						refresh();
						return;
					}
					const prev = nextTurns[idx]!;
					const updated = makeMessage(draft);
					nextTurns[idx] = { ...updated, id: prev.id, plainRefs: draft.plainRefs, sequence: prev.sequence };
					terminal?.replaceDraft(current.stashed);
					print("Updated next-turn message in place.");
					refresh();
					return;
				}
				const idx = steering.findIndex((item) => item.id === current.id);
				const prev = idx >= 0 ? steering[idx] : undefined;
				if (!prev || !session.agent.unqueueMessage(prev.text, prev.id)) {
					print("That message was already delivered to the model; kept your edited text.");
					if (current.stashed.text) getReturned().push(current.stashed);
					terminal?.replaceDraft(draft);
					refresh();
					return;
				}
				try {
					const updated = makeMessage(draft);
					session.queueFollowUp(updated.text, updated.images, prev.id);
					steering[idx] = { ...updated, id: prev.id, plainRefs: draft.plainRefs, sequence: prev.sequence };
					terminal?.replaceDraft(current.stashed);
					print("Updated pending message in place.");
				} catch (error) {
					session.queueFollowUp(prev.text, prev.images, prev.id);
					print(String(error));
					terminal?.replaceDraft(draft);
				}
				refresh();
				return;
			}
			const line = draft.text;
			const trimmed = line.trim();
			if (!trimmed) return;
			const hasRef = hasPlainRef(draft);
			const queuePrefix =
				line.startsWith("/queue ") &&
				!draft.plainRefs.some(
					(span) =>
						span.start >= 0 &&
						span.end <= draft.text.length &&
						span.end > span.start &&
						span.start < 7 &&
						draft.text.slice(span.start, span.end) === span.text,
				);
			if ((turnState !== "idle" || userShell) && !hasRef && line === "/cancel") {
				stopTurn();
				return;
			}
			if ((turnState !== "idle" || userShell) && !hasRef && (line === "/quit" || line === "/exit")) {
				rl.close();
				return;
			}
			if (turnState !== "idle" && !hasRef && trimmed === "/queue") {
				printPendingQueue();
				return;
			}
			if (turnState !== "idle" && !hasRef && trimmed === "/promote") {
				if (turnState === "stopping") {
					print("Turn is stopping; wait for it to finish before promoting.");
					return;
				}
				const oldest = nextTurns[0];
				if (!oldest) {
					print("No queued next-turn message to promote.");
					return;
				}
				try {
					session.queueFollowUp(oldest.text, oldest.images, oldest.id);
					nextTurns.shift();
					steering.push(oldest);
					printRaw(
						`${styleText(THREAD_BRANCH, { fg: palette.rule })}${styleText("↑ ", { fg: palette.accent })}${styleText(`Promoted to steer: ${shortPreview(oldest.rawText ?? oldest.text)}`, { fg: palette.dim })}`,
					);
					refresh();
				} catch (error) {
					print(String(error));
				}
				return;
			}
			if (turnState !== "idle" && !hasRef && trimmed.startsWith("/steer ")) {
				const steerDraft = sliceDraft(draft, 7);
				if (!steerDraft.text.trim()) return;
				queueSteeringDraft(steerDraft);
				return;
			}
			if (turnState !== "idle" && !hasRef && (trimmed === "/retract" || trimmed.startsWith("/retract "))) {
				handleRetractCommand(trimmed.slice("/retract".length));
				return;
			}
			if (turnState !== "idle" && queuePrefix) {
				const value = sliceDraft(draft, 7);
				if (!value.text.trim()) return;
				try { queueNext(value); } catch (error) { print(String(error)); returnDraft(value); }
				return;
			}
			if (turnState !== "idle" && !hasRef && line.startsWith("!")) {
				if (userShell) {
					print("A shell command is already running. Stop it before starting another.");
					return;
				}
				const shellRun = runShellCommand(trimmed, true);
				activeShellPromise = shellRun.finally(() => {
					if (activeShellPromise === shellRun) activeShellPromise = null;
				});
				return;
			}
			if (turnState !== "idle" && !hasRef && line.startsWith("/")) {
				const firstSpace = trimmed.search(/\s/);
				const rawCmd = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
				const cmd = SLASH_ALIASES[rawCmd] ?? rawCmd;
				if (!TUI_UI_COMMAND_NAMES.has(cmd)) {
					if (/^\/[a-z0-9][a-z0-9_-]*$/.test(cmd)) {
						const expanded = expandUserSlashCommand(trimmed);
						if (expanded !== null) {
							queueSteeringDraft(draft, expanded);
							return;
						}
					}
					if (/^\/[a-z0-9_-]+$/.test(cmd)) {
						reportUnknownCommand(cmd, trimmed);
						return;
					}
					queueSteeringDraft(draft);
					return;
				}
			}
			if (turnState !== "idle" && (hasRef || (!line.startsWith("/") && !line.startsWith("!")))) {
				queueSteeringDraft(draft);
				return;
			}
			if (lineWaiter) {
				const w = lineWaiter;
				lineWaiter = null;
				w(draft);
			} else {
				lineQueue.push(draft);
			}
		};

		onClose = () => {
			if (terminal) {
				subpromptAbort?.abort();
				subpromptQueue.length = 0;
			}
			if (subpromptWaiter) {
				const w = subpromptWaiter;
				subpromptWaiter = null;
				w(null);
			}
			if (terminal) stopTurn();
			if (lineWaiter) {
				const w = lineWaiter;
				lineWaiter = null;
				w(null);
			}
		};

		const runMessage = async (draft: DraftInput) => {
			const authIssue = credentialsProblem(session.agent.cfg as unknown as Record<string, never>, session.homeDir);
			if (authIssue && terminal) {
				returnDraft(draft);
				printRaw(`  ${styleText("!", { fg: palette.warn, bold: true })} ${styleText(authIssue, { fg: palette.warn })}`);
				await openInteractiveLogin();
				return;
			}
			let next: QueuedTurn | undefined;
			try { next = { ...makeMessage(draft), plainRefs: draft.plainRefs }; }
			catch (error) { print(String(error)); returnDraft(draft); return; }
			quoteOriginsBySession.delete(session.sessionDir);
			const takeSteeringEntry = (message: { readonly id?: string; readonly text: string }): PendingPrompt | undefined => {
				const idx = message.id
					? steering.findIndex((item) => item.id === message.id)
					: steering.findIndex((item) => item.text === message.text);
				return idx >= 0 ? steering.splice(idx, 1)[0] : undefined;
			};
			while (next) {
				const succeeded = await runUserTurn(next);
				if (!succeeded || (terminal && closed)) {
					const pending = session.agent.takePending();
					const unsent: DraftInput[] = [
						...pending.map((message) => {
							const entry = takeSteeringEntry(message);
							return plainDraft(entry?.rawText ?? message.text, entry?.plainRefs ?? []);
						}),
						...nextTurns.splice(0).map((message) => plainDraft(message.text, message.plainRefs)),
					];
					steering.length = 0;
					returnDraftBatch(unsent);
					if (unsent.length) print("Queued messages were left unsent. Use ↑ on empty input to retrieve drafts.");
					refresh();
					break;
				}
				// Upstream control.py:607 & agent.py:1694-1697: take one leftover message so runTurn
				// delivers each remaining queued message as its own user item without joining with "\n\n".
				const [leftover] = session.agent.takePending(1);
				if (leftover) {
					const entry = takeSteeringEntry(leftover);
					next = {
						text: leftover.text,
						images: leftover.images,
						plainRefs: entry?.plainRefs ?? [],
					};
				} else {
					next = nextTurns.shift();
				}
			}
		};

		refresh();
		if (options.initialMessage) await runMessage(plainDraft(options.initialMessage));

		while (!closed || lineQueue.length > 0) {
			const nextDraft =
				lineQueue.length > 0
					? (lineQueue.shift() ?? null)
					: await new Promise<DraftInput | null>((resolve) => {
							lineWaiter = resolve;
						});
			if (nextDraft === null) break;
			const nextLine = nextDraft.text;
			const trimmed = nextLine.trim();
			if (!trimmed) continue;
			const hasRef = hasPlainRef(nextDraft);
			const queuePrefix =
				nextLine.startsWith("/queue ") &&
				!nextDraft.plainRefs.some(
					(span) =>
						span.start >= 0 &&
						span.end <= nextDraft.text.length &&
						span.end > span.start &&
						span.start < 7 &&
						nextDraft.text.slice(span.start, span.end) === span.text,
				);
			if (queuePrefix) {
				const message = sliceDraft(nextDraft, 7);
				if (message.text.trim()) await runMessage(message);
				continue;
			}

			if (!hasRef && nextLine.startsWith("/")) {
				try {
					const action = await handleSlashCommand(nextLine);
					if (action === "quit") break;
					if (typeof action === "object" && "submitText" in action) {
						await runMessage(plainDraft(action.submitText));
						continue;
					}
				} catch (error) {
					print(error instanceof Error ? error.message : String(error));
				}
				refresh();
				continue;
			}

			if (!hasRef && nextLine.startsWith("!")) {
				await runShellCommand(trimmed, false);
				continue;
			}

			await runMessage(nextDraft);
		}
	} finally {
		titleAbort.abort();
		abortUserShell();
		await awaitActiveShell();
		stopPulse();
		finishSlam();
		process.off("SIGINT", onSigInt);
		rl.off("SIGINT", onSigInt);
		rl.close();
	}

	return 0;
}

export async function pickResumeSession(options: {
	readonly cwd: string;
	readonly homeDir: string;
	readonly input: Readable;
	readonly output: Writable;
	readonly stderr: Writable;
}): Promise<string | undefined> {
	const localRows = sessionsForCwd(options.cwd, { interactiveOnly: true, homeDir: options.homeDir });
	if (localRows.length === 0) {
		options.stderr.write("No earlier session in this directory; starting a new one.\n");
		return undefined;
	}
	const ttyInput = options.input instanceof ReadStream ? options.input : null;
	const ttyOutput = options.output instanceof WriteStream ? options.output : null;
	if (!ttyInput || !ttyOutput || process.env["TERM"] === "dumb") {
		return localRows[0]?.path;
	}

	const settings = loadSettings(options.homeDir);
	const palette = settings["theme"] === "light" ? TUI_PALETTES.light : TUI_PALETTES.dark;
	const terminal = new TerminalPrompt(ttyInput, ttyOutput);
	terminal.setPalette(palette);
	let showAll = false;
	const loadItems = (): OverlayPickerItem[] => {
		const rows = showAll
			? allSessions(options.homeDir)
			: sessionsForCwd(options.cwd, { interactiveOnly: true, homeDir: options.homeDir });
		return rows.map((row) => {
			const when = new Date(row.updated * 1000).toISOString().slice(0, 16).replace("T", " ");
			const where = showAll ? ` · ${formatShortPath(row.cwd)}` : "";
			return {
				id: row.path,
				label: row.title || row.id,
				detail: `${row.id} · ${when} · ${row.turns} turns${where}`,
				filterText: `${row.id} ${row.title} ${row.cwd}`,
			};
		});
	};

	terminal.start();
	try {
		const picked = await terminal.pickOverlay({
			title: "Resume session (this folder)",
			items: loadItems(),
			hint: "↑↓ move · Enter resume · Ctrl+A toggle all folders · Esc new session",
			onExtraKey: (key) => {
				if (key.ctrl && key.name === "a") {
					showAll = !showAll;
					return {
						refreshItems: loadItems(),
						title: showAll ? "Resume session (all folders)" : "Resume session (this folder)",
					};
				}
				return null;
			},
		});
		return picked.kind === "selected" ? picked.item.id : undefined;
	} finally {
		terminal.reader.close();
	}
}
