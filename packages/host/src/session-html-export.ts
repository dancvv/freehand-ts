import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
	convertTranscript,
	imageMime,
	isJsonObject,
	isProviderName,
	normalizePersistedCost,
	withoutContextPrefix,
	type JsonObject,
	type MutableJsonObject,
	type ProviderName,
} from "@freehandts/core";
import { readMessageRecords, resolveTimelinePictures } from "./message-records.js";
import { normalizeTranscriptItems, sessionInfo } from "./session.js";

const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const MAX_EXPORT_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_EXPORT_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_EXPORT_MD_OUTPUT_LINES = 60;
const MAX_EXPORT_HTML_OUTPUT_LINES = 400;
const OUTPUT_FILE_RE = /^t\d+_c\d+\.txt$/;

export interface ExportTimelineEntry {
	readonly kind: "user" | "shared" | "assistant" | "bash" | "edit" | "compaction" | "compaction_failed" | "interrupt" | "refusal";
	readonly text?: string;
	readonly rawText?: string;
	readonly ts?: number | null;
	readonly queued?: boolean;
	readonly images?: number;
	readonly imageStart?: number;
	readonly command?: string;
	readonly description?: string;
	readonly exitCode?: number | null;
	readonly killed?: boolean;
	readonly durationS?: number | null;
	readonly output?: string;
	readonly error?: string;
	readonly you?: boolean;
	readonly itemsBefore?: number;
	readonly itemsAfter?: number;
	readonly tokensBefore?: number;
	readonly tokensAfterEst?: number;
	readonly fallback?: boolean;
}

function canonicalOrResolved(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

export function readBoundedSessionFile(filePath: string, maxBytes: number): Buffer | null {
	try {
		const lst = lstatSync(filePath);
		if (!lst.isFile() || lst.isSymbolicLink()) return null;
		const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const st = fstatSync(fd);
			if (!st.isFile()) return null;
			const length = Math.min(st.size, maxBytes);
			const buf = Buffer.alloc(length);
			let offset = 0;
			while (offset < length) {
				const read = readSync(fd, buf, offset, length - offset, offset);
				if (read <= 0) break;
				offset += read;
			}
			return offset === length ? buf : buf.subarray(0, offset);
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}

function readBoundedText(filePath: string, maxBytes: number): string | null {
	const buf = readBoundedSessionFile(filePath, maxBytes);
	return buf ? buf.toString("utf8") : null;
}

function readSafeJsonObject(filePath: string, maxBytes = 2 * 1024 * 1024): MutableJsonObject | null {
	const raw = readBoundedText(filePath, maxBytes);
	if (raw === null) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		return isJsonObject(parsed) ? { ...parsed } : null;
	} catch {
		return null;
	}
}

function parseJsonLine(raw: string): JsonObject | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		return isJsonObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

export function safeReadBashOutput(sessionDir: string, source: unknown, command: string): string {
	if (typeof source !== "string" || !source) return "";
	const outputsDir = canonicalOrResolved(join(sessionDir, "log", "outputs"));
	const resolvedSource = resolve(source);
	const fileName = basename(resolvedSource);
	if (!OUTPUT_FILE_RE.test(fileName)) return "";
	const targetPath = dirname(resolvedSource) === outputsDir
		? resolvedSource
		: join(outputsDir, fileName);
	if (dirname(targetPath) !== outputsDir) return "";
	const text = readBoundedText(targetPath, MAX_EXPORT_OUTPUT_BYTES);
	if (text === null) return "";
	const prefix = `$ ${command}\n`;
	if (command && text.startsWith(prefix)) {
		return text.slice(prefix.length);
	}
	const nl = text.indexOf("\n");
	return nl >= 0 ? text.slice(nl + 1) : text;
}

function extractTranscriptMessages(sessionDir: string): Array<{ readonly role: "user" | "assistant"; readonly text: string; readonly rawText?: string }> {
	const raw = readBoundedText(join(sessionDir, "transcript.json"), MAX_TRANSCRIPT_BYTES);
	if (!raw) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	const items = normalizeTranscriptItems(parsed);
	if (!items) return [];
	const cfg = readSafeJsonObject(join(sessionDir, "config.json"));
	const provider: ProviderName = cfg && isProviderName(cfg["provider"]) ? cfg["provider"] : "openai-responses";
	let normalized: readonly JsonObject[];
	try {
		normalized = convertTranscript(items, provider, "openai-responses");
	} catch {
		normalized = items;
	}

	const messages: Array<{ readonly role: "user" | "assistant"; readonly text: string; readonly rawText?: string }> = [];
	for (const item of normalized) {
		const role = item["role"];
		if (role !== "user" && role !== "assistant") continue;
		const content = item["content"];
		let text = "";
		if (typeof content === "string") {
			text = content;
		} else if (Array.isArray(content)) {
			text = content
				.map((part) => (isJsonObject(part) && typeof part["text"] === "string" ? part["text"] : ""))
				.join("");
		} else if (Array.isArray(item["parts"])) {
			text = item["parts"]
				.map((part) => (isJsonObject(part) && typeof part["text"] === "string" ? part["text"] : ""))
				.join("");
		}
		if (role === "user" && text.trimStart().startsWith("[harness]")) continue;
		const cleaned = (role === "user" ? withoutContextPrefix(text) : text).trim();
		if (cleaned) messages.push(role === "user" ? { role, text: cleaned, rawText: text } : { role, text: cleaned });
	}
	return messages;
}

export function buildRewindAwareTimeline(sessionDir: string): ExportTimelineEntry[] {
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	const raw = readBoundedText(journalPath, MAX_JOURNAL_BYTES);
	const out: ExportTimelineEntry[] = [];
	const userStartIndices: number[] = [];
	let imageCursor = 0;
	let pendingBash: {
		command: string;
		description: string;
	} | null = null;
	let sawRewind = false;

	const flushPending = (interrupted: boolean) => {
		if (!pendingBash) return;
		out.push({
			kind: "bash",
			command: pendingBash.command,
			description: pendingBash.description,
			exitCode: null,
			killed: interrupted,
			durationS: null,
			output: "",
		});
		pendingBash = null;
	};

	if (raw !== null) {
		for (const line of raw.split(/\r?\n/)) {
			if (!line.trim()) continue;
			const ev = parseJsonLine(line);
			if (!ev) continue;
			const kind = ev["kind"];
			if ((kind === "user" || kind === "interrupt" || kind === "assistant" || kind === "rewind") && pendingBash) {
				flushPending(kind === "interrupt");
			}
			if (kind === "rewind") {
				sawRewind = true;
				const users = typeof ev["users"] === "number" && Number.isInteger(ev["users"]) && ev["users"] >= 0 ? ev["users"] : 0;
				const cut = users < userStartIndices.length ? (userStartIndices[users] ?? out.length) : out.length;
				out.length = cut;
				userStartIndices.length = Math.min(users, userStartIndices.length);
				pendingBash = null;
			} else if (kind === "user") {
				const rawText = typeof ev["text"] === "string" ? ev["text"] : "";
				if (ev["context_only"]) {
					out.push({ kind: "shared", text: rawText });
				} else {
					const queued = Boolean(ev["queued"]);
					if (!queued) userStartIndices.push(out.length);
					const images =
						!queued && typeof ev["images"] === "number" && Number.isInteger(ev["images"]) && ev["images"] > 0
							? ev["images"]
							: 0;
					const imageStart = imageCursor;
					imageCursor += images;
					out.push({
						kind: "user",
						text: withoutContextPrefix(rawText).trim(),
						rawText,
						ts: typeof ev["ts"] === "number" ? ev["ts"] : null,
						queued,
						images,
						imageStart,
					});
				}
			} else if (kind === "assistant" && typeof ev["text"] === "string" && ev["text"]) {
				out.push({ kind: "assistant", text: ev["text"] });
			} else if (kind === "tool_call") {
				flushPending(false);
				if (ev["tool"] === "bash") {
					const args = parseJsonLine(typeof ev["args"] === "string" ? ev["args"] : "{}") ?? {};
					pendingBash = {
						command: typeof args["command"] === "string" ? args["command"] : "",
						description: typeof args["description"] === "string" ? args["description"] : "",
					};
				}
			} else if ((kind === "tool_result" || kind === "tool_error") && ev["tool"] === "bash" && pendingBash) {
				const output = kind === "tool_error"
					? (typeof ev["error"] === "string" ? ev["error"] : "")
					: safeReadBashOutput(sessionDir, ev["output"], pendingBash.command);
				out.push({
					kind: "bash",
					command: pendingBash.command,
					description: pendingBash.description,
					exitCode: typeof ev["exit_code"] === "number" ? ev["exit_code"] : (kind === "tool_error" ? 1 : 0),
					killed: Boolean(ev["killed"]),
					durationS: typeof ev["duration_s"] === "number" ? ev["duration_s"] : null,
					output,
					error: kind === "tool_error" && typeof ev["error"] === "string" ? ev["error"] : undefined,
				});
				pendingBash = null;
			} else if (kind === "transcript_edit") {
				out.push({
					kind: "edit",
					you: ev["when"] === "between turns",
					itemsBefore: typeof ev["items_before"] === "number" ? ev["items_before"] : undefined,
					itemsAfter: typeof ev["items_after"] === "number" ? ev["items_after"] : undefined,
				});
			} else if (kind === "compaction" || kind === "compaction_failed") {
				out.push({
					kind,
					tokensBefore: typeof ev["tokens_before"] === "number" ? ev["tokens_before"] : undefined,
					tokensAfterEst: typeof ev["estimated_tokens_after"] === "number" ? ev["estimated_tokens_after"] : undefined,
					fallback: ev["fallback"] === true ? true : undefined,
					error: typeof ev["error"] === "string" ? ev["error"] : undefined,
				});
			} else if (kind === "interrupt") {
				out.push({ kind: "interrupt" });
			} else if (kind === "refusal") {
				out.push({ kind: "refusal" });
			}
		}
		flushPending(false);
	}

	if (out.length === 0 && !sawRewind) {
		for (const msg of extractTranscriptMessages(sessionDir)) {
			out.push(msg.rawText !== undefined ? { kind: msg.role, text: msg.text, rawText: msg.rawText } : { kind: msg.role, text: msg.text });
		}
	}

	return out;
}

function escapeHtml(raw: string): string {
	return raw
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function renderInlineMarkdown(raw: string): string {
	const placeholders: string[] = [];
	const withCode = raw.replace(/`([^`\n]+)`/g, (_match, code: string) => {
		const token = `\u0000CODE${placeholders.length}\u0000`;
		placeholders.push(`<code>${escapeHtml(code)}</code>`);
		return token;
	});
	let html = escapeHtml(withCode);
	html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) =>
		`<a href="${url}" rel="noopener noreferrer">${label}</a>`,
	);
	html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	html = html.replace(/~~([^~]+)~~/g, "<del>$1</del>");
	html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
	return html.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => placeholders[Number(idx)] ?? "");
}

function renderSafeMarkdownHtml(markdown: string): string {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const out: string[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i] ?? "";
		if (!line.trim()) {
			i++;
			continue;
		}
		const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(line);
		if (fenceMatch) {
			const fence = fenceMatch[1] ?? "```";
			const lang = (fenceMatch[2] ?? "").trim().replace(/[^A-Za-z0-9_+-]/g, "");
			const codeLines: string[] = [];
			i++;
			while (i < lines.length && !(lines[i] ?? "").startsWith(fence)) {
				codeLines.push(lines[i] ?? "");
				i++;
			}
			if (i < lines.length) i++;
			const cls = lang ? ` class="language-${escapeHtml(lang)}"` : "";
			out.push(`<pre><code${cls}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
			continue;
		}
		const heading = /^(#{1,6})\s+(.+)$/.exec(line);
		if (heading) {
			const level = (heading[1] ?? "#").length;
			out.push(`<h${level}>${renderInlineMarkdown(heading[2] ?? "")}</h${level}>`);
			i++;
			continue;
		}
		if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(line)) {
			out.push("<hr>");
			i++;
			continue;
		}
		if (line.startsWith(">")) {
			const quoteLines: string[] = [];
			while (i < lines.length && (lines[i] ?? "").startsWith(">")) {
				quoteLines.push((lines[i] ?? "").replace(/^>\s?/, ""));
				i++;
			}
			out.push(`<blockquote>${renderSafeMarkdownHtml(quoteLines.join("\n"))}</blockquote>`);
			continue;
		}
		if (/^\s*[-*+]\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
				items.push(`<li>${renderInlineMarkdown((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""))}</li>`);
				i++;
			}
			out.push(`<ul>${items.join("")}</ul>`);
			continue;
		}
		if (/^\s*\d+\.\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
				items.push(`<li>${renderInlineMarkdown((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""))}</li>`);
				i++;
			}
			out.push(`<ol>${items.join("")}</ol>`);
			continue;
		}
		const para: string[] = [line];
		i++;
		while (
			i < lines.length &&
			(lines[i] ?? "").trim() !== "" &&
			!/^(`{3,}|~{3,}|#{1,6}\s|>|\s*[-*+]\s+|\s*\d+\.\s+|(\*{3,}|-{3,}|_{3,})\s*$)/.test(lines[i] ?? "")
		) {
			para.push(lines[i] ?? "");
			i++;
		}
		out.push(`<p>${para.map(renderInlineMarkdown).join("<br>")}</p>`);
	}
	return out.join("\n");
}

function renderEmbeddedImage(imagePath: string): string {
	const data = readBoundedSessionFile(imagePath, MAX_EXPORT_IMAGE_BYTES + 1);
	if (!data || data.length === 0 || data.length > MAX_EXPORT_IMAGE_BYTES) return "";
	const mime = imageMime(data);
	if (!mime) return "";
	return `<img class="att" alt="${escapeHtml(basename(imagePath))}" src="data:${mime};base64,${data.toString("base64")}">`;
}

function clipOutputLines(raw: string, maxLines: number): string[] {
	const trimmed = raw.replace(/\n+$/, "");
	if (!trimmed) return [];
	const lines = trimmed.split(/\r?\n/);
	if (lines.length <= maxLines) return lines;
	const half = Math.floor(maxLines / 2);
	return [...lines.slice(0, half), `… ${lines.length - maxLines} lines …`, ...lines.slice(-half)];
}

const EXPORT_HTML_CSS = `
:root { --bg:#ffffff; --fg:#1f2328; --dim:#6e7781; --card:#f6f8fa; --line:#d8dee4; --accent:#0e8a7e; --ok:#1a7f37;
  --err:#cf222e; --code:#eff1f3; --you:#eef6f5; }
@media (prefers-color-scheme: dark) { :root { --bg:#0d1117; --fg:#e6edf3; --dim:#8b949e; --card:#161b22; --line:#30363d;
  --accent:#4fd1c5; --ok:#4eba65; --err:#ff6b6b; --code:#1f242c; --you:#122624; } }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif; }
main { max-width:880px; margin:0 auto; padding:40px 20px 80px; }
header h1 { font-size:24px; line-height:1.3; margin:0 0 8px; }
.meta { color:var(--dim); font-size:13px; overflow-wrap:anywhere; }
.stats { display:flex; flex-wrap:wrap; gap:8px; margin:16px 0 32px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:6px 12px; font-size:13px; }
.stat b { display:block; font-size:16px; }
.entry { margin:18px 0; }
.you { background:var(--you); border-left:3px solid var(--accent); border-radius:6px; padding:10px 14px; white-space:pre-wrap; overflow-wrap:anywhere; }
.label { font-size:12px; color:var(--dim); text-transform:uppercase; letter-spacing:.04em; margin-bottom:4px; }
.reply > :first-child { margin-top:0; } .reply > :last-child { margin-bottom:0; }
.reply pre, pre.out { background:var(--code); border-radius:6px; padding:10px 12px; overflow-x:auto; font-size:13px; line-height:1.45; }
code { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:.92em; }
.reply :not(pre) > code { background:var(--code); padding:1px 5px; border-radius:4px; }
details.tool { border:1px solid var(--line); border-radius:8px; background:var(--card); }
details.tool > summary { cursor:pointer; padding:8px 12px; list-style:none; display:flex; gap:8px; align-items:baseline; font-size:14px; }
details.tool > summary::-webkit-details-marker { display:none; }
details.tool[open] > summary { border-bottom:1px solid var(--line); }
.dot { color:var(--ok); } .bad .dot { color:var(--err); }
.name { font-weight:600; } .arg { font-family:ui-monospace,Menlo,monospace; font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; min-width:0; }
.side { color:var(--dim); font-size:12px; white-space:nowrap; }
details.tool .body { padding:4px 12px 12px; }
pre.out { margin:8px 0 0; white-space:pre-wrap; overflow-wrap:anywhere; }
.note { color:var(--dim); font-size:13px; text-align:center; margin:22px 0; }
.note::before, .note::after { content:"—"; margin:0 8px; color:var(--line); }
img.att { max-width:100%; border-radius:6px; border:1px solid var(--line); margin-top:8px; display:block; }
footer { color:var(--dim); font-size:12px; margin-top:48px; text-align:center; }
`.trim();

export function renderSessionMarkdownExport(sessionDir: string, maxOutputLines = MAX_EXPORT_MD_OUTPUT_LINES): string {
	const id = basename(sessionDir);
	const info = sessionInfo(sessionDir);
	const cfg = readSafeJsonObject(join(sessionDir, "config.json")) ?? {};
	const meta = info?.meta ?? {};
	const title = info?.title || id;
	const timeline = buildRewindAwareTimeline(sessionDir);
	const fence = "````";
	const out: string[] = [
		`# ${title}`,
		"",
		`FreeHandTS session \`${id}\` · ${info?.cwd ?? ""} · ${String(cfg["provider"] ?? "openai-responses")} ${String(cfg["model"] ?? "")} · started ${info?.created ?? ""}`,
		"",
	];
	for (const entry of timeline) {
		if (entry.kind === "user") {
			out.push(`## You${entry.queued ? " (queued while the model worked)" : ""}`, "", entry.text ?? "", "");
		} else if (entry.kind === "shared") {
			out.push("## You (shared)", "", `${fence}text`, entry.text ?? "", fence, "");
		} else if (entry.kind === "assistant") {
			out.push("## Model", "", entry.text ?? "", "");
		} else if (entry.kind === "bash") {
			const body = clipOutputLines(entry.output ?? "", maxOutputLines);
			const status = entry.exitCode == null ? "interrupted" : entry.killed ? "killed (timeout)" : `exit ${entry.exitCode}`;
			const dur = entry.durationS !== null && entry.durationS !== undefined ? `, ${entry.durationS}s` : "";
			out.push(`${fence}console`, `$ ${entry.command ?? ""}`, ...body, `[${status}${dur}]`, fence, "");
		} else if (entry.kind === "edit") {
			const who = entry.you ? "You edited" : "The model edited";
			out.push(`> ↺ ${who} the context (${entry.itemsBefore ?? 0} → ${entry.itemsAfter ?? 0} items)`, "");
		} else if (entry.kind === "interrupt") {
			out.push("> ⏹ interrupted", "");
		} else if (entry.kind === "refusal") {
			out.push("> The model declined to continue", "");
		}
	}
	if (Object.keys(meta).length > 0) {
		const inTok = typeof meta["input_tokens"] === "number" ? meta["input_tokens"] : 0;
		const cachedTok = typeof meta["cached_tokens"] === "number" ? meta["cached_tokens"] : 0;
		const outTok = typeof meta["output_tokens"] === "number" ? meta["output_tokens"] : 0;
		const cachedPct = inTok > 0 ? Math.round((100 * cachedTok) / inTok) : 0;
		const { costUsd, costKnown } = normalizePersistedCost(meta);
		const costStr = costKnown
			? `$${costUsd.toFixed(2)} at API prices`
			: "cost unknown";
		out.push(
			"---",
			"",
			`${String(meta["model_calls"] ?? 0)} model calls · ${String(meta["tool_calls"] ?? 0)} tool calls · input ${inTok.toLocaleString("en-US")} tokens (${cachedPct}% cached) · output ${outTok.toLocaleString("en-US")} · ${costStr}`,
			"",
		);
	}
	return out.join("\n");
}

export function renderSessionHtmlExport(sessionDir: string): string {
	const id = basename(sessionDir);
	const info = sessionInfo(sessionDir);
	const cfg = readSafeJsonObject(join(sessionDir, "config.json")) ?? {};
	const meta = info?.meta ?? {};
	const title = info?.title || id;
	const timeline = buildRewindAwareTimeline(sessionDir);
	const records = readMessageRecords(sessionDir);
	const acceptedUsers = timeline.filter((entry) => entry.kind === "user" && !entry.queued);
	const resolvedPictures = resolveTimelinePictures(sessionDir, acceptedUsers, records);
	let acceptedIndex = 0;
	const parts: string[] = [];

	for (const entry of timeline) {
		if (entry.kind === "user") {
			let pics = "";
			if (!entry.queued) {
				const names = resolvedPictures[acceptedIndex++] ?? [];
				for (const name of names) {
					pics += renderEmbeddedImage(join(sessionDir, "images", name));
				}
			}
			const label = `You${entry.queued ? " · sent while the model worked" : ""}`;
			parts.push(`<div class="entry"><div class="label">${label}</div><div class="you">${escapeHtml(entry.text ?? "")}</div>${pics}</div>`);
		} else if (entry.kind === "shared") {
			parts.push(`<div class="entry"><div class="label">You · shared output</div><pre class="out">${escapeHtml(entry.text ?? "")}</pre></div>`);
		} else if (entry.kind === "assistant") {
			parts.push(`<div class="entry reply">${renderSafeMarkdownHtml(entry.text ?? "")}</div>`);
		} else if (entry.kind === "bash") {
			const command = entry.command ?? "";
			const ok = entry.exitCode === 0 && !entry.killed;
			const side = entry.exitCode === null || entry.exitCode === undefined
				? "interrupted"
				: `${entry.killed ? "killed (timeout)" : `exit ${entry.exitCode}`}${entry.durationS !== null && entry.durationS !== undefined ? ` · ${entry.durationS}s` : ""}`;
			const lines = clipOutputLines(entry.output ?? "", MAX_EXPORT_HTML_OUTPUT_LINES);
			const summaryArg = entry.description || command.split(/\r?\n/, 1)[0] || "";
			const body =
				`<pre class="out"><code>$ ${escapeHtml(command)}</code></pre>` +
				(lines.length > 0 ? `<pre class="out">${escapeHtml(lines.join("\n"))}</pre>` : "");
			parts.push(
				`<div class="entry"><details class="tool${ok ? "" : " bad"}"><summary><span class="dot">●</span><span class="name">Bash</span><span class="arg">${escapeHtml(summaryArg)}</span><span class="side">${escapeHtml(side)}</span></summary><div class="body">${body}</div></details></div>`,
			);
		} else if (entry.kind === "edit") {
			const who = entry.you ? "You edited the context" : "The model edited its context";
			parts.push(`<div class="note">✂ ${escapeHtml(who)}: ${entry.itemsBefore ?? 0} → ${entry.itemsAfter ?? 0} items</div>`);
		} else if (entry.kind === "compaction") {
			const head = entry.fallback ? "Context nearly full, compacted as a fallback" : "Context compacted";
			parts.push(`<div class="note">${head} (${entry.tokensBefore ?? 0} → ${entry.tokensAfterEst ?? 0} est. tokens)</div>`);
		} else if (entry.kind === "compaction_failed") {
			parts.push(`<div class="note">Context compaction failed${entry.error ? `: ${escapeHtml(entry.error)}` : ""}</div>`);
		} else if (entry.kind === "interrupt") {
			parts.push('<div class="note">Interrupted</div>');
		} else if (entry.kind === "refusal") {
			parts.push('<div class="note">The model declined to continue</div>');
		}
	}

	const stats: Array<readonly [string, string]> = [];
	if (Object.keys(meta).length > 0) {
		const inp = typeof meta["input_tokens"] === "number" ? meta["input_tokens"] : 0;
		const cachedTok = typeof meta["cached_tokens"] === "number" ? meta["cached_tokens"] : 0;
		const cached = inp > 0 ? `${Math.round((100 * cachedTok) / inp)}%` : "–";
		const outTok = typeof meta["output_tokens"] === "number" ? meta["output_tokens"] : 0;
		const { costUsd, costKnown } = normalizePersistedCost(meta);
		const costPrefix = meta["auth"] === "chatgpt" ? "≈" : "";
		const cost = costKnown ? `${costPrefix}$${costUsd.toFixed(2)}` : "unknown";
		stats.push(
			["Model calls", String(meta["model_calls"] ?? 0)],
			["Tool calls", String(meta["tool_calls"] ?? 0)],
			["Input tokens", inp.toLocaleString("en-US")],
			["Cached", cached],
			["Output tokens", outTok.toLocaleString("en-US")],
			[meta["auth"] === "chatgpt" ? "Cost at API prices" : "Cost", cost],
			["Context edits", String(meta["transcript_edits"] ?? 0)],
		);
	}
	const started = (info?.created ?? "").replace("T", " ").slice(0, 16);
	const modelLabel = typeof cfg["model"] === "string" ? cfg["model"] : "";
	const effortLabel = typeof cfg["reasoning_effort"] === "string" ? cfg["reasoning_effort"] : "";
	const metaPieces = [modelLabel, effortLabel, info?.cwd ?? "", started ? `started ${started}` : ""].filter(Boolean);
	const headerHtml =
		`<header><h1>${escapeHtml(title)}</h1><div class="meta">${escapeHtml(metaPieces.join(" · "))}</div></header>` +
		`<div class="stats">${stats.map(([label, value]) => `<div class="stat"><b>${escapeHtml(value)}</b>${escapeHtml(label)}</div>`).join("")}</div>`;
	const exportedAt = new Date().toISOString().replace("T", " ").slice(0, 16);
	return (
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
		`<title>${escapeHtml(title)} · FreeHandTS</title><style>${EXPORT_HTML_CSS}</style></head><body><main>${headerHtml}` +
		`${parts.join("\n")}` +
		`<footer>Exported from FreeHandTS on ${escapeHtml(exportedAt)} · session ${escapeHtml(id)}</footer></main></body></html>\n`
	);
}

export const exportSessionHtml = renderSessionHtmlExport;
