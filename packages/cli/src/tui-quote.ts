import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isJsonObject } from "@freehandts/core";
import type { FreehandSession } from "@freehandts/sdk";
import {
	SubpromptCancelledError,
	terminalText,
	withAbortSignal,
	type SubpromptPickerChoice,
	type SubpromptPickerView,
} from "./terminal.js";
import { safeInlineText } from "./workbench.js";

const MAX_EXCERPT_CHARS = 8_000;

export interface QuotableMessage {
	readonly index: number;
	readonly role: "user" | "assistant";
	readonly text: string;
	readonly lines: readonly string[];
}

export interface QuoteSelection {
	readonly sessionDir: string;
	readonly sessionId: string;
	readonly messageIndex: number;
	readonly role: "user" | "assistant";
	readonly rangeLabel: string;
	readonly excerpt: string;
	readonly blockText: string;
}

export interface QuoteBrowserContext {
	readonly getSession: () => FreehandSession;
	readonly initialArg: string;
	readonly print: (line: string) => void;
	readonly readLine: () => Promise<string | null>;
	readonly setSubprompt: (label: string | null) => void;
	readonly signal?: AbortSignal;
	readonly canInsert?: boolean;
	readonly onViewChange?: (view: SubpromptPickerView | null) => void;
	readonly getHighlightedChoice?: () => SubpromptPickerChoice | null;
}

const roleBadge = (role: "user" | "assistant"): string => (role === "assistant" ? "Reply" : "Question");

function snippet(text: string, maxChars = 64): string {
	const single = safeInlineText(text).replace(/\s+/g, " ").trim();
	return single.length <= maxChars ? single : `${single.slice(0, maxChars - 1)}…`;
}

export function normalizeQuoteExcerpt(raw: string): string {
	const clean = terminalText(raw).replace(/^\n+|\n+$/g, "");
	return clean.length <= MAX_EXCERPT_CHARS ? clean : `${clean.slice(0, MAX_EXCERPT_CHARS - 1)}…`;
}

export function formatQuoteBlock(role: "user" | "assistant", rawExcerpt: string): string {
	const excerpt = normalizeQuoteExcerpt(rawExcerpt);
	if (!excerpt.trim()) return "";
	const header = role === "assistant" ? "> Quoted reply:" : "> Quoted question:";
	const body = excerpt.split("\n").map((line) => (line.length > 0 ? `> ${line}` : ">")).join("\n");
	return `${header}\n${body}`;
}

export function readQuotableMessages(sessionDir: string): QuotableMessage[] {
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	if (!existsSync(journalPath)) return [];
	const messages: QuotableMessage[] = [];
	for (const raw of readFileSync(journalPath, "utf8").split(/\r?\n/)) {
		if (!raw.trim()) continue;
		let ev: unknown;
		try { ev = JSON.parse(raw); } catch { continue; }
		if (!isJsonObject(ev)) continue;
		let role: "user" | "assistant" | null = null;
		let body = "";
		if (ev["kind"] === "user" && !ev["context_only"]) {
			role = "user";
			const text = String(ev["text"] ?? "");
			body = text.includes("</context>") ? (text.split("</context>").at(-1) ?? text).trim() : text;
		} else if (ev["kind"] === "assistant" && typeof ev["text"] === "string") {
			role = "assistant";
			body = ev["text"];
		}
		if (!role) continue;
		const normalized = terminalText(body).replace(/^\n+|\n+$/g, "");
		if (!normalized.trim()) continue;
		messages.push({ index: messages.length + 1, role, text: normalized, lines: normalized.split("\n") });
	}
	return messages;
}

export function parseLineRange(input: string, lineCount: number): { readonly start: number; readonly end: number } | null {
	const m = input.trim().match(/^l?(\d+)(?:\s*(?:-|\.\.|:|,)\s*l?(\d+))?$/i);
	if (!m) return null;
	const a = Number(m[1]);
	const b = m[2] !== undefined ? Number(m[2]) : a;
	if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < 1 || a > lineCount || b > lineCount) {
		return null;
	}
	return { start: Math.min(a, b), end: Math.max(a, b) };
}

function lineAt(text: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < Math.min(offset, text.length); i += 1) {
		if (text.charCodeAt(i) === 10) line += 1;
	}
	return line;
}

export function findTextExcerpt(
	messageText: string,
	rawQuery: string,
): { readonly excerpt: string; readonly lineStart: number; readonly lineEnd: number } | null {
	const query = rawQuery.trim();
	if (!query) return null;
	const lower = messageText.toLowerCase();
	const sep = query.indexOf("..");
	if (sep > 0 && sep < query.length - 2) {
		const left = query.slice(0, sep).trim();
		const right = query.slice(sep + 2).trim();
		if (left && right) {
			const startIdx = lower.indexOf(left.toLowerCase());
			const endIdx = startIdx >= 0 ? lower.indexOf(right.toLowerCase(), startIdx + left.length) : -1;
			if (startIdx >= 0 && endIdx >= 0) {
				const endPos = endIdx + right.length;
				const excerpt = messageText.slice(startIdx, endPos);
				if (excerpt.trim()) {
					return { excerpt, lineStart: lineAt(messageText, startIdx), lineEnd: lineAt(messageText, Math.max(startIdx, endPos - 1)) };
				}
			}
		}
	}
	const idx = lower.indexOf(query.toLowerCase());
	if (idx < 0) return null;
	const endPos = idx + query.length;
	return {
		excerpt: messageText.slice(idx, endPos),
		lineStart: lineAt(messageText, idx),
		lineEnd: lineAt(messageText, Math.max(idx, endPos - 1)),
	};
}

export async function runQuoteBrowser(ctx: QuoteBrowserContext): Promise<QuoteSelection | null> {
	if (ctx.signal?.aborted) return null;
	const canInsert = ctx.canInsert ?? true;
	const isCancelled = (error?: unknown): boolean =>
		error instanceof SubpromptCancelledError || Boolean(ctx.signal?.aborted);
	const initial = ctx.getSession();
	const boundSessionDir = initial.sessionDir;
	const boundSessionId = initial.statusSnapshot().sessionId;

	const assertSameSession = (): void => {
		if (ctx.signal?.aborted) throw new SubpromptCancelledError();
		if (ctx.getSession().sessionDir !== boundSessionDir) throw new Error("Active session changed; closed /quote.");
	};

	const messages = readQuotableMessages(boundSessionDir);
	if (messages.length === 0) {
		ctx.print(`No past questions or answers in session ${safeInlineText(boundSessionId)} to quote.`);
		return null;
	}

	type State =
		| { readonly kind: "messages"; readonly filter: string }
		| { readonly kind: "lines"; readonly message: QuotableMessage; readonly markedStart: number | null }
		| { readonly kind: "preview"; readonly message: QuotableMessage; readonly rangeLabel: string; readonly excerpt: string; readonly blockText: string };
	const view: { state: State } = { state: { kind: "messages", filter: "" } };

	const byIndex = (raw: string): QuotableMessage | null => {
		if (!/^\d+$/.test(raw)) return null;
		const n = Number(raw);
		return Number.isSafeInteger(n) && n >= 1 && n <= messages.length ? messages[n - 1]! : null;
	};

	const showMessages = (filter = ""): void => {
		assertSameSession();
		view.state = { kind: "messages", filter };
		const q = filter.trim().toLowerCase();
		const list = q
			? messages.filter((m) => m.text.toLowerCase().includes(q) || roleBadge(m.role).toLowerCase().includes(q))
			: messages;
		const rows = [
			`Quote · session ${safeInlineText(boundSessionId)} (${list.length} message${list.length === 1 ? "" : "s"}${filter ? `, filter "${safeInlineText(filter)}"` : ""})`,
			...(canInsert ? [] : ["Non-TTY mode: draft insertion is unavailable; confirming prints the quoted excerpt."]),
			...(list.length === 0
				? ["  (no matching messages)"]
				: list.map((m) => `  ${m.index}. ${m.role === "assistant" ? "[Reply]   " : "[Question]"} ${snippet(m.text)} (${m.lines.length} line${m.lines.length === 1 ? "" : "s"})`)),
			"Actions: ↑/↓ choose · Enter/<n> select lines · Tab/p <n> preview all · /<query> filter · a all · q/Esc cancel",
		];
		ctx.print(rows.join("\n"));
		const preferred = list.findLast((m) => m.role === "assistant") ?? list.at(-1);
		const choices: SubpromptPickerChoice[] = list.map((m) => ({
			label: `[${roleBadge(m.role)}] ${snippet(m.text, 48)}`,
			path: `msg:${m.index}`,
			commandIndex: m.index,
			kind: "action",
			enterCommand: String(m.index),
			tabCommand: `p ${m.index}`,
			hint: "↑/↓ choose, Enter select lines, Tab preview all, Esc cancel",
		}));
		ctx.onViewChange?.(choices.length > 0 ? { choices, activePath: preferred ? `msg:${preferred.index}` : null } : null);
	};

	const showLines = (message: QuotableMessage, markedStart: number | null = null, activeLine = markedStart ?? 1): void => {
		assertSameSession();
		view.state = { kind: "lines", message, markedStart };
		const rows = [
			`Quote message #${message.index} [${roleBadge(message.role)}] · session ${safeInlineText(boundSessionId)} (${message.lines.length} line${message.lines.length === 1 ? "" : "s"})`,
			...message.lines.map((line, i) => ` ${markedStart === i + 1 ? "*" : " "}L${i + 1}: ${safeInlineText(line)}`),
			...(markedStart !== null ? [`  Range start marked at L${markedStart} · move with ↑/↓ and type e (or e <n>) to finish range`] : []),
			"Actions: ↑/↓ line · Enter preview line · <start>-<end> range · s/e mark range · /<text> match text · a all · b back · q/Esc cancel",
		];
		ctx.print(rows.join("\n"));
		const choices: SubpromptPickerChoice[] = message.lines.map((line, i) => {
			const n = i + 1;
			const cmd = markedStart !== null ? `${Math.min(markedStart, n)}-${Math.max(markedStart, n)}` : String(n);
			return {
				label: `L${n}: ${snippet(line, 52) || "(blank line)"}`,
				path: `line:${n}`,
				commandIndex: n,
				kind: "action",
				enterCommand: cmd,
				tabCommand: cmd,
				hint: markedStart !== null ? `↑/↓ end line (from L${markedStart}), Enter preview range, b back, Esc cancel` : "↑/↓ line, Enter preview line, <start>-<end> or s/e range, /<text> match, Esc cancel",
			};
		});
		ctx.onViewChange?.({ choices, activePath: `line:${activeLine}` });
	};

	const showPreview = (message: QuotableMessage, rangeLabel: string, rawExcerpt: string): boolean => {
		assertSameSession();
		const blockText = formatQuoteBlock(message.role, rawExcerpt);
		if (!blockText) {
			ctx.print("Selected range has no text to quote. Choose another line range or text match.");
			return false;
		}
		view.state = { kind: "preview", message, rangeLabel, excerpt: normalizeQuoteExcerpt(rawExcerpt), blockText };
		ctx.print([
			`Quote preview · session ${safeInlineText(boundSessionId)} · #${message.index} [${roleBadge(message.role)}] · ${rangeLabel}`,
			"---",
			blockText,
			"---",
			`Confirm: ${canInsert ? "Enter / Tab / i insert into draft" : "Enter / i print confirmed quote"} · <start>-<end> adjust · /<text> match · b back · q/Esc cancel`,
		].join("\n"));
		ctx.onViewChange?.({
			choices: [{
				label: `Confirm quote (#${message.index} ${roleBadge(message.role)}, ${rangeLabel})`,
				path: "preview",
				commandIndex: 0,
				kind: "action",
				enterCommand: "i",
				tabCommand: "i",
				hint: canInsert ? "Enter/Tab insert into draft, b back, Esc cancel" : "Enter confirm quote, b back, Esc cancel",
			}],
			activePath: "preview",
		});
		return true;
	};

	const previewRange = (msg: QuotableMessage, start: number, end: number): boolean => {
		const label =
			start === 1 && end === msg.lines.length
				? msg.lines.length === 1 ? "line 1" : `all lines (1-${msg.lines.length})`
				: start === end ? `line ${start}` : `lines ${start}-${end}`;
		return showPreview(msg, label, msg.lines.slice(start - 1, end).join("\n"));
	};

	const previewText = (msg: QuotableMessage, query: string): boolean => {
		const matched = findTextExcerpt(msg.text, query);
		if (!matched) {
			ctx.print(`No text matching "${safeInlineText(query)}" in message #${msg.index}.`);
			return false;
		}
		const label = matched.lineStart === matched.lineEnd ? `matched text on L${matched.lineStart}` : `matched text L${matched.lineStart}-L${matched.lineEnd}`;
		return showPreview(msg, label, matched.excerpt);
	};

	ctx.setSubprompt("quote> ");
	try {
		const arg = ctx.initialArg.trim();
		const [first, ...rest] = arg ? arg.split(/\s+/) : [];
		const direct = first ? byIndex(first) : null;
		if (!arg) {
			showMessages();
		} else if (direct && rest.length === 0) {
			showLines(direct);
		} else if (direct) {
			const target = rest.join(" ");
			const range = parseLineRange(target, direct.lines.length);
			if (!(range ? previewRange(direct, range.start, range.end) : previewText(direct, target))) showLines(direct);
		} else {
			showMessages(arg);
		}

		while (!ctx.signal?.aborted) {
			let raw: string | null;
			try { raw = await withAbortSignal(ctx.readLine(), ctx.signal); }
			catch (error) { if (isCancelled(error)) return null; throw error; }
			if (raw === null || ctx.signal?.aborted) return null;
			const input = raw.trim();
			if (!input) continue;
			const lower = input.toLowerCase();
			if (lower === "q" || lower === "quit" || lower === "exit" || lower === "/quit" || lower === "/exit" || lower === "/cancel") {
				return null;
			}
			try {
				assertSameSession();
				const cur = view.state;
				if (cur.kind === "messages") {
					if (lower === "a" || lower === "all") { showMessages(); continue; }
					if (input.startsWith("/")) { showMessages(input.slice(1).trim()); continue; }
					const pMatch = input.match(/^p\s+(\d+)$/i);
					const msg = byIndex(pMatch ? pMatch[1]! : input);
					if (msg) {
						if (pMatch) previewRange(msg, 1, msg.lines.length);
						else showLines(msg);
						continue;
					}
					ctx.print("Enter a message number, p <n> to preview all, /<query> to filter, or q to cancel.");
					continue;
				}
				const { message } = cur;
				if (cur.kind === "preview" && (lower === "i" || lower === "insert" || lower === "y" || lower === "confirm")) {
					return {
						sessionDir: boundSessionDir,
						sessionId: boundSessionId,
						messageIndex: message.index,
						role: message.role,
						rangeLabel: cur.rangeLabel,
						excerpt: cur.excerpt,
						blockText: cur.blockText,
					};
				}
				if (lower === "b" || lower === "back") {
					if (cur.kind === "preview") showLines(message);
					else showMessages();
					continue;
				}
				if (lower === "a" || lower === "all") { previewRange(message, 1, message.lines.length); continue; }
				if (input.startsWith("/")) {
					const q = input.slice(1).trim();
					if (q) previewText(message, q);
					else ctx.print("Provide text to match: /<text> or /<start>..<end>");
					continue;
				}
				if (cur.kind === "lines" && /^s(?:\s+\S+)?$/i.test(input)) {
					const explicit = input.slice(1).trim();
					const parsed = explicit ? parseLineRange(explicit, message.lines.length) : null;
					const lineNum = parsed?.start ?? ctx.getHighlightedChoice?.()?.commandIndex ?? 1;
					showLines(message, lineNum, lineNum);
					continue;
				}
				if (cur.kind === "lines" && /^e(?:\s+\S+)?$/i.test(input)) {
					const explicit = input.slice(1).trim();
					const parsed = explicit ? parseLineRange(explicit, message.lines.length) : null;
					const endLine = parsed?.start ?? ctx.getHighlightedChoice?.()?.commandIndex ?? message.lines.length;
					const startLine = cur.markedStart ?? endLine;
					previewRange(message, Math.min(startLine, endLine), Math.max(startLine, endLine));
					continue;
				}
				const range = parseLineRange(input.replace(/^p\s+/i, ""), message.lines.length);
				if (range) { previewRange(message, range.start, range.end); continue; }
				ctx.print(cur.kind === "preview"
					? "Press Enter/Tab or type i to insert into draft, <start>-<end> to adjust, b back, or q to cancel."
					: "Enter a line or <start>-<end>, s/e to mark range, /<text> to match text, a for all, b back, or q to cancel.");
			} catch (error) {
				if (isCancelled(error)) return null;
				ctx.print(safeInlineText(error instanceof Error ? error.message : String(error)));
				if (ctx.getSession().sessionDir !== boundSessionDir) return null;
			}
		}
		return null;
	} finally {
		ctx.setSubprompt(null);
		ctx.onViewChange?.(null);
	}
}
