import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
	folderTrust,
	inspectWorkspaceInstructions,
	listWorkspaceDirectory,
	previewWorkspaceFile,
	readWorkspaceRule,
	saveWorkspaceRule,
	searchWorkspaceFiles,
	type InstructionEntry,
	type InstructionScope,
	type WorkspaceFileEntry,
} from "@freehandts/host";
import type { FreehandSession } from "@freehandts/sdk";
import {
	openTranscriptEditor,
	SubpromptCancelledError,
	terminalText,
	validateEditorCommand,
	withAbortSignal,
	type SubpromptPickerChoice,
	type SubpromptPickerView,
} from "./terminal.js";

const FILES_PAGE_SIZE = 25;
const PREVIEW_MAX_LINES = 40;
const PREVIEW_MAX_CHARS = 4000;
const RULE_READ_MAX_BYTES = 256 * 1024;

export function safeInlineText(text: string): string {
	return terminalText(text).replace(/\n/g, " ");
}

export function safePathForDraft(path: string): string {
	if (terminalText(path) !== path) return "";
	for (let i = 0; i < path.length; i += 1) {
		const code = path.charCodeAt(i);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return "";
	}
	return path;
}

export interface ResolvedSessionWorkspace {
	readonly sessionDir: string;
	readonly cwd: string;
	readonly homeDir: string;
	readonly project: string | null;
	readonly trusted: boolean;
	readonly trustState: boolean | null;
	readonly projectEnabled: boolean;
	readonly policySource: "session" | "trust";
}

function readJsonObject(filePath: string, label: string): Record<string, unknown> {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		throw new Error(`Cannot read session ${label}; refusing workspace access.`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(`Session ${label} is not valid JSON; refusing workspace access.`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Session ${label} is malformed; refusing workspace access.`);
	}
	return parsed as Record<string, unknown>;
}

function canonicalExistingDirectory(value: string): string | null {
	if (!value || !value.trim() || value.includes("\0") || !isAbsolute(value)) return null;
	try {
		const canonical = realpathSync(value);
		return statSync(canonical).isDirectory() ? canonical : null;
	} catch {
		return null;
	}
}

export function resolveSessionWorkspace(
	session: Pick<FreehandSession, "workdir" | "sessionDir" | "homeDir">,
): ResolvedSessionWorkspace {
	const runtimeRaw = session.workdir;
	if (typeof runtimeRaw !== "string" || !runtimeRaw.trim() || runtimeRaw.includes("\0") || !isAbsolute(runtimeRaw)) {
		throw new Error("Session has no valid absolute runtime working directory.");
	}
	const runtimeCwd = resolve(runtimeRaw);
	const runtimeCanonical = canonicalExistingDirectory(runtimeRaw);
	if (!runtimeCanonical) {
		throw new Error(`Session workspace directory is unavailable: ${safeInlineText(runtimeCwd)}`);
	}

	const configPath = join(session.sessionDir, "config.json");
	const cfg = lstatSync(configPath, { throwIfNoEntry: false }) ? readJsonObject(configPath, "config.json") : {};
	const meta = readJsonObject(join(session.sessionDir, "session.json"), "session.json");

	const hasCfgWorkdir = Object.hasOwn(cfg, "workdir") && cfg["workdir"] !== undefined;
	let cfgCanonical: string | null = null;
	if (hasCfgWorkdir) {
		const cfgWorkdirRaw = cfg["workdir"];
		if (typeof cfgWorkdirRaw !== "string") {
			throw new Error("Session config.json has an invalid workdir; refusing workspace access.");
		}
		cfgCanonical = canonicalExistingDirectory(cfgWorkdirRaw);
		if (!cfgCanonical) {
			throw new Error("Session config.json has an invalid or unavailable workdir; refusing workspace access.");
		}
	}

	const hasMetaCwd = Object.hasOwn(meta, "cwd") && meta["cwd"] !== undefined;
	let metaCanonical: string | null = null;
	if (hasMetaCwd) {
		const metaCwdRaw = meta["cwd"];
		if (typeof metaCwdRaw !== "string") {
			throw new Error("Session session.json has an invalid cwd; refusing workspace access.");
		}
		metaCanonical = canonicalExistingDirectory(metaCwdRaw);
		if (!metaCanonical) {
			throw new Error("Session session.json has an invalid or unavailable cwd; refusing workspace access.");
		}
	}

	if (cfgCanonical === null && metaCanonical === null) {
		throw new Error("Session has no saved workspace directory; refusing workspace access.");
	}
	if (
		(cfgCanonical !== null && cfgCanonical !== runtimeCanonical) ||
		(metaCanonical !== null && metaCanonical !== runtimeCanonical)
	) {
		throw new Error("Session workspace metadata contradicts runtime cwd; refusing workspace access.");
	}

	const metaProjectRaw = meta["project"];
	let project: string | null;
	if (metaProjectRaw === null || metaProjectRaw === undefined) {
		project = null;
	} else if (typeof metaProjectRaw === "string" && metaProjectRaw.trim() && isAbsolute(metaProjectRaw)) {
		project = resolve(metaProjectRaw);
	} else {
		throw new Error("Session session.json has an invalid project marker; refusing workspace access.");
	}

	const trustState = folderTrust(runtimeCwd, session.homeDir);
	const trusted = trustState === true;
	const cfgProjectInstructions = cfg["project_instructions"];
	const policySource: "session" | "trust" = typeof cfgProjectInstructions === "boolean" ? "session" : "trust";
	const projectEnabled = typeof cfgProjectInstructions === "boolean" ? cfgProjectInstructions : trusted;

	return {
		sessionDir: session.sessionDir,
		cwd: runtimeCwd,
		homeDir: session.homeDir,
		project,
		trusted,
		trustState,
		projectEnabled,
		policySource,
	};
}

type TranscriptState = "empty" | "nonempty" | "unknown";

function inspectTranscriptState(session: FreehandSession): TranscriptState {
	const transcriptPath = join(session.sessionDir, "transcript.json");
	try {
		const raw = readFileSync(transcriptPath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (Array.isArray(parsed)) return parsed.length === 0 ? "empty" : "nonempty";
		if (parsed && typeof parsed === "object") {
			const obj = parsed as Record<string, unknown>;
			if (Array.isArray(obj["items"])) return obj["items"].length === 0 ? "empty" : "nonempty";
			if (Array.isArray(obj["messages"])) return obj["messages"].length === 0 ? "empty" : "nonempty";
		}
		return "unknown";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | null)?.code;
		if (code === "ENOENT") {
			return session.statusSnapshot().turn === 0 ? "empty" : "nonempty";
		}
		return "unknown";
	}
}

function trustLabel(trustState: boolean | null): string {
	if (trustState === true) return "trusted";
	if (trustState === false) return "untrusted";
	return "not decided";
}

function formatInstructionGroup(title: string, entries: readonly InstructionEntry[]): string[] {
	const lines = [`${title}:`];
	if (entries.length === 0) {
		lines.push("  (none)");
		return lines;
	}
	for (const entry of entries) {
		const badge = entry.eligible ? "[eligible]" : "[inactive]";
		const detail = safeInlineText(entry.detail).trim();
		const suffix = detail ? ` — ${detail}` : "";
		lines.push(`  - ${badge} ${safeInlineText(entry.name)}  ${safeInlineText(entry.path)}${suffix}`);
	}
	return lines;
}

export async function formatInstructionsSummary(session: FreehandSession): Promise<string> {
	const ws = resolveSessionWorkspace(session);
	const scope: InstructionScope = {
		cwd: ws.cwd,
		homeDir: ws.homeDir,
		projectEnabled: ws.projectEnabled,
	};
	const entries = await inspectWorkspaceInstructions(scope);
	const transcriptState = inspectTranscriptState(session);

	const userEntries = entries.filter((entry) => entry.kind === "user");
	const projectEntries = entries.filter((entry) => entry.kind === "project");
	const skillEntries = entries.filter((entry) => entry.kind === "skill");

	const lines: string[] = [
		"Instructions (current disk)",
		`  Workspace: ${safeInlineText(ws.cwd)}`,
		ws.project !== null
			? `  Project:   ${safeInlineText(ws.project)}`
			: "  Project:   (scratch workspace — local rule editing unavailable)",
		`  Project instructions policy: ${ws.projectEnabled ? "enabled" : "disabled"} (${ws.policySource === "session" ? "session config" : "folder trust fallback"}; distinct from Bash/sandbox)`,
		`  Current folder trust: ${trustLabel(ws.trustState)}`,
	];

	if (transcriptState === "empty") {
		lines.push(
			"  Context status: native transcript is currently empty on disk; if this session receives its first user submission while empty, eligible current-disk entries below apply to first-turn context.",
		);
	} else if (transcriptState === "nonempty") {
		lines.push(
			"  Context status: transcript already has entries on disk; this listing reflects current disk eligibility only and does not assert what was loaded into prior turns.",
		);
	} else {
		lines.push(
			"  Context status: transcript state could not be verified on disk; this listing reflects current disk eligibility only and does not assert what was loaded.",
		);
	}

	lines.push(
		...formatInstructionGroup("User instructions", userEntries),
		...formatInstructionGroup("Project instructions", projectEntries),
		...formatInstructionGroup("Skills", skillEntries),
	);

	if (ws.project !== null && ws.trusted && ws.projectEnabled) {
		lines.push(
			"  Edit cwd-local rule: /instructions edit (edits existing AGENTS.md or CLAUDE.md, or creates AGENTS.md when neither exists; global/ancestor rules and skills are read-only)",
		);
	} else if (ws.project === null) {
		lines.push("  Edit cwd-local rule: unavailable (scratch workspace; explicit local project required)");
	} else if (!ws.trusted) {
		lines.push("  Edit cwd-local rule: unavailable (current folder trust required)");
	} else {
		lines.push("  Edit cwd-local rule: unavailable (project instructions are disabled)");
	}
	lines.push("");
	return lines.join("\n");
}

function writePrivateFile(filePath: string, content: string): void {
	const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
	const fd = openSync(filePath, flags, 0o600);
	try {
		const buf = Buffer.from(content, "utf8");
		let offset = 0;
		while (offset < buf.length) {
			offset += writeSync(fd, buf, offset, buf.length - offset);
		}
	} finally {
		closeSync(fd);
	}
}

function readPrivateEditedRule(filePath: string, maxBytes: number = RULE_READ_MAX_BYTES): string {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const fd = openSync(filePath, flags);
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw new Error("Edited rule copy is not a regular file.");
		if (st.nlink > 1) throw new Error("Edited rule copy must not have multiple links.");
		if (st.size > maxBytes) throw new Error(`Edited rule exceeds the ${maxBytes} byte limit.`);
		const chunks: Buffer[] = [];
		const buf = Buffer.allocUnsafe(8192);
		let total = 0;
		while (true) {
			const count = readSync(fd, buf, 0, buf.length, null);
			if (count === 0) break;
			total += count;
			if (total > maxBytes) throw new Error(`Edited rule exceeds the ${maxBytes} byte limit.`);
			chunks.push(Buffer.from(buf.subarray(0, count)));
		}
		return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total));
	} finally {
		closeSync(fd);
	}
}

function trySafeCleanup(dirPath: string): void {
	try {
		rmSync(dirPath, { recursive: true, force: true });
	} catch {
		// best effort cleanup
	}
}

export interface EditInstructionRuleOptions {
	readonly getSession: () => FreehandSession;
	readonly editor: string | undefined;
	readonly print: (line: string) => void;
	readonly withTerminal?: <T>(run: () => Promise<T>) => Promise<T>;
}

export async function editWorkspaceInstructionRule(options: EditInstructionRuleOptions): Promise<void> {
	const initialSession = options.getSession();
	const ws = resolveSessionWorkspace(initialSession);
	if (ws.project === null) {
		options.print("Cannot edit local project instructions in a scratch workspace (explicit local project required).");
		return;
	}
	if (!ws.trusted) {
		options.print(
			`Cannot edit local project instructions: current folder is not trusted (${trustLabel(ws.trustState)}).`,
		);
		return;
	}
	if (!ws.projectEnabled) {
		options.print("Cannot edit local project instructions: project instructions are disabled.");
		return;
	}
	if (!options.editor || !options.editor.trim()) {
		options.print("Set $VISUAL or $EDITOR to edit local project instructions.");
		return;
	}
	validateEditorCommand(options.editor, { rejectRelativeExecutable: true });

	const scope: InstructionScope = {
		cwd: ws.cwd,
		homeDir: ws.homeDir,
		projectEnabled: ws.projectEnabled,
	};
	const current = await readWorkspaceRule(scope);
	options.print(
		current.version === null
			? `Creating ${current.name} in ${safeInlineText(ws.cwd)} via editor...`
			: `Editing ${current.name} in ${safeInlineText(ws.cwd)} via editor...`,
	);

	const tempDir = mkdtempSync(join(tmpdir(), "freehandts-rule-"));
	chmodSync(tempDir, 0o700);
	const tempFile = join(tempDir, current.name);
	let keepRecovery = false;
	try {
		writePrivateFile(tempFile, current.text);
		const launch = () =>
			openTranscriptEditor(options.editor!, tempFile, {
				cwd: tempDir,
				rejectRelativeExecutable: true,
			});
		try {
			if (options.withTerminal) await options.withTerminal(launch);
			else await launch();
		} catch (editorError) {
			const msg = safeInlineText(editorError instanceof Error ? editorError.message : String(editorError));
			try {
				const candidate = readPrivateEditedRule(tempFile);
				if (candidate !== current.text) {
					keepRecovery = true;
					options.print(`Editor did not succeed: ${msg}`);
					options.print(`Recovery draft kept at: ${safeInlineText(tempFile)}`);
					return;
				}
			} catch {
				// ignore unreadable draft after failed launch
			}
			options.print(`Editor did not succeed: ${msg}`);
			return;
		}

		let editedText: string;
		try {
			editedText = readPrivateEditedRule(tempFile);
		} catch (readError) {
			const msg = safeInlineText(readError instanceof Error ? readError.message : String(readError));
			const code = (readError as NodeJS.ErrnoException | null)?.code;
			if (code !== "ELOOP" && code !== "ENOENT") {
				keepRecovery = true;
				options.print(`Could not read edited ${current.name}: ${msg}`);
				options.print(`Recovery draft kept at: ${safeInlineText(tempFile)}`);
			} else {
				options.print(`Could not read edited ${current.name}: ${msg}`);
			}
			return;
		}

		if (current.version === null && editedText.length === 0) {
			options.print(`Aborted creating ${current.name} (empty draft).`);
			return;
		}
		if (current.version !== null && editedText === current.text) {
			options.print(`No changes made to ${current.name}.`);
			return;
		}

		try {
			const liveSession = options.getSession();
			if (liveSession.sessionDir !== ws.sessionDir) {
				throw new Error("Active session changed while editing.");
			}
			const freshWs = resolveSessionWorkspace(liveSession);
			if (freshWs.cwd !== ws.cwd || freshWs.project === null || !freshWs.trusted) {
				throw new Error("Session workspace trust or project eligibility changed while editing.");
			}
			const saved = await saveWorkspaceRule(
				{ cwd: freshWs.cwd, homeDir: freshWs.homeDir, projectEnabled: freshWs.projectEnabled },
				{ name: current.name, version: current.version },
				editedText,
			);
			options.print(
				current.version === null
					? `Created ${saved.name} in ${safeInlineText(freshWs.cwd)}.`
					: `Saved ${saved.name} in ${safeInlineText(freshWs.cwd)}.`,
			);
			options.print(
				"Updated on disk; existing transcripts are not rewritten (applies on first submission to an empty session when project instructions are enabled).",
			);
		} catch (saveError) {
			keepRecovery = true;
			const msg = safeInlineText(saveError instanceof Error ? saveError.message : String(saveError));
			options.print(`Could not save ${current.name}: ${msg}`);
			options.print(`Recovery draft kept at: ${safeInlineText(tempFile)}`);
		}
	} finally {
		if (!keepRecovery) trySafeCleanup(tempDir);
	}
}

function formatPreviewText(text: string): string {
	const clean = terminalText(text).replace(/\t/g, "  ");
	const allLines = clean.split("\n");
	let truncated = allLines.length > PREVIEW_MAX_LINES;
	let body = allLines.slice(0, PREVIEW_MAX_LINES).join("\n");
	if (body.length > PREVIEW_MAX_CHARS) {
		body = body.slice(0, PREVIEW_MAX_CHARS);
		truncated = true;
	}
	if (truncated) {
		body += `\n… (preview truncated; ${allLines.length} lines total)`;
	}
	return body;
}

function parseEntryIndex(raw: string, total: number): number | null {
	if (!/^\d+$/.test(raw)) return null;
	const index = Number(raw);
	if (!Number.isSafeInteger(index) || index < 1 || index > total) return null;
	return index - 1;
}

function parentDir(dir: string): string {
	const idx = dir.lastIndexOf("/");
	return idx === -1 ? "" : dir.slice(0, idx);
}

export type FilesBrowserChoice = SubpromptPickerChoice;
export type FilesBrowserView = SubpromptPickerView;

export interface FilesBrowserContext {
	readonly getSession: () => FreehandSession;
	readonly initialArg: string;
	readonly print: (line: string) => void;
	readonly readLine: () => Promise<string | null>;
	readonly setSubprompt: (label: string | null) => void;
	readonly signal?: AbortSignal;
	readonly canInsert?: boolean;
	readonly onViewChange?: (view: FilesBrowserView) => void;
}

export async function runFilesBrowser(ctx: FilesBrowserContext): Promise<string | null> {
	if (ctx.signal?.aborted) return null;
	const canInsert = ctx.canInsert ?? true;
	const isCancelled = (error?: unknown): boolean =>
		error instanceof SubpromptCancelledError || Boolean(ctx.signal?.aborted);
	const withCancel = <T>(promise: Promise<T>): Promise<T> => withAbortSignal(promise, ctx.signal);

	const initialWs = resolveSessionWorkspace(ctx.getSession());
	const boundSessionDir = initialWs.sessionDir;
	const boundCwd = initialWs.cwd;

	const assertSameWorkspace = (): ResolvedSessionWorkspace => {
		if (ctx.signal?.aborted) {
			throw new SubpromptCancelledError();
		}
		const live = ctx.getSession();
		if (live.sessionDir !== boundSessionDir) {
			throw new Error("Active session changed; closed /files.");
		}
		const verified = resolveSessionWorkspace(live);
		if (verified.cwd !== boundCwd) {
			throw new Error("Session workspace changed; closed /files.");
		}
		return verified;
	};

	let mode: "browse" | "search" = "browse";
	const isSearchMode = (): boolean => mode === "search";
	let currentDir = "";
	let searchQuery = "";
	let entries: readonly WorkspaceFileEntry[] = [];
	let truncated = false;
	let page = 0;
	let selectedFile: string | null = null;

	const rootLabel = (): string => {
		const suffix =
			initialWs.project === null
				? " (scratch)"
				: initialWs.project !== boundCwd
					? ` (project: ${safeInlineText(initialWs.project)})`
					: "";
		return `Files · ${safeInlineText(boundCwd)}${suffix}`;
	};

	const makeChoice = (entry: WorkspaceFileEntry, commandIndex: number): FilesBrowserChoice => {
		const tag = entry.kind === "directory" ? "[dir]" : "[file]";
		const display = entry.kind === "directory" ? `${safeInlineText(entry.path)}/` : safeInlineText(entry.path);
		return {
			label: `${tag} ${display}`,
			path: entry.path,
			commandIndex,
			kind: entry.kind,
		};
	};

	const emitView = (activePath: string | null = selectedFile, ensureActive = false): void => {
		if (!ctx.onViewChange) return;
		const start = page * FILES_PAGE_SIZE;
		const slice = entries.slice(start, start + FILES_PAGE_SIZE);
		const choices: FilesBrowserChoice[] = slice.map((entry, i) => makeChoice(entry, start + i + 1));
		let resolvedActive: string | null = null;
		if (activePath !== null) {
			if (choices.some((choice) => choice.path === activePath)) {
				resolvedActive = activePath;
			} else if (ensureActive) {
				const fullIdx = entries.findIndex((entry) => entry.path === activePath);
				if (fullIdx !== -1) {
					choices.unshift(makeChoice(entries[fullIdx]!, fullIdx + 1));
				} else {
					choices.unshift({
						label: `[file] ${safeInlineText(activePath)}`,
						path: activePath,
						commandIndex: 0,
						kind: "file",
					});
				}
				resolvedActive = activePath;
			}
		}
		ctx.onViewChange({ choices, activePath: resolvedActive });
	};

	const printListing = (): void => {
		if (ctx.signal?.aborted) return;
		const totalPages = Math.max(1, Math.ceil(entries.length / FILES_PAGE_SIZE));
		const start = page * FILES_PAGE_SIZE;
		const slice = entries.slice(start, start + FILES_PAGE_SIZE);
		const lines: string[] = [rootLabel()];
		if (mode === "browse") {
			const dirLabel = currentDir ? `${safeInlineText(currentDir)}/` : "./";
			lines.push(
				`Directory: ${dirLabel} (${entries.length} items${truncated ? ", truncated" : ""})`,
			);
		} else {
			lines.push(
				`Search: "${safeInlineText(searchQuery)}" (${entries.length} matches${truncated ? ", truncated — refine query" : ""})`,
			);
		}
		if (!canInsert) {
			lines.push("Non-TTY mode: draft insertion is unavailable; selecting a file prints its path.");
		}
		if (entries.length === 0) {
			lines.push(mode === "browse" ? "  (no entries)" : "  (no matches)");
		} else {
			for (let i = 0; i < slice.length; i += 1) {
				const entry = slice[i]!;
				const num = start + i + 1;
				const tag = entry.kind === "directory" ? "[dir] " : "[file]";
				const display = entry.kind === "directory" ? `${safeInlineText(entry.path)}/` : safeInlineText(entry.path);
				lines.push(`  ${num}. ${tag} ${display}`);
			}
			if (totalPages > 1) {
				lines.push(`  Page ${page + 1}/${totalPages} (showing ${start + 1}-${start + slice.length} of ${entries.length} · next / prev)`);
			}
		}
		lines.push("Actions: <n> open/preview · i <n> insert · p <n> preview · /<query> search · .. up · r root · q close");
		ctx.print(lines.join("\n"));
		emitView(selectedFile, false);
	};

	const loadDirectory = async (dir: string): Promise<void> => {
		assertSameWorkspace();
		const result = await listWorkspaceDirectory(boundCwd, dir);
		assertSameWorkspace();
		mode = "browse";
		currentDir = dir;
		entries = result.entries;
		truncated = result.truncated;
		page = 0;
		selectedFile = null;
		printListing();
	};

	const loadSearch = async (query: string): Promise<void> => {
		assertSameWorkspace();
		const result = await searchWorkspaceFiles(boundCwd, query);
		assertSameWorkspace();
		mode = "search";
		searchQuery = query;
		entries = result.entries;
		truncated = result.truncated;
		page = 0;
		selectedFile = null;
		printListing();
	};

	const previewFooter = (entryPath: string): string =>
		`Selected: ${safeInlineText(entryPath)} · ${canInsert ? "i insert path" : "i select path (non-TTY; prints path)"} · b back · q close`;

	const previewEntry = async (entryPath: string): Promise<void> => {
		assertSameWorkspace();
		selectedFile = entryPath;
		try {
			const preview = await withCancel(previewWorkspaceFile(boundCwd, entryPath));
			assertSameWorkspace();
			if (preview.kind === "text") {
				ctx.print(
					[
						`Preview [text]: ${safeInlineText(entryPath)}`,
						"---",
						formatPreviewText(preview.text),
						"---",
						previewFooter(entryPath),
					].join("\n"),
				);
			} else {
				const mimeMatch = preview.dataUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,/i);
				const mime = mimeMatch?.[1] ?? "image";
				ctx.print(
					[
						`Preview [image]: ${safeInlineText(entryPath)} (${mime}) — image binary not rendered in terminal${canInsert ? "; insert adds plain path only" : "; plain path only"}`,
						previewFooter(entryPath),
					].join("\n"),
				);
			}
		} catch (error) {
			if (isCancelled(error)) throw error;
			const reason = safeInlineText(error instanceof Error ? error.message : String(error));
			ctx.print(
				[
					`Preview [unavailable]: ${safeInlineText(entryPath)} — ${reason}`,
					previewFooter(entryPath),
				].join("\n"),
			);
		}
		emitView(entryPath, true);
	};

	ctx.setSubprompt("files> ");
	try {
		const arg = ctx.initialArg.trim();
		try {
			if (!arg || arg === "." || arg === "./") {
				await withCancel(loadDirectory(""));
			} else if (arg.startsWith("/") || /(^|[\\/])\.\.($|[\\/])/.test(arg)) {
				await withCancel(loadDirectory(arg));
			} else if (arg.endsWith("/")) {
				await withCancel(loadDirectory(arg.replace(/^\.\//, "").replace(/\/+$/, "")));
			} else {
				const normalized = arg.replace(/^\.\//, "").replace(/\/+$/, "");
				try {
					await withCancel(loadDirectory(normalized));
				} catch (error) {
					if (isCancelled(error)) return null;
					await withCancel(loadSearch(arg));
				}
			}
		} catch (error) {
			if (isCancelled(error)) return null;
			throw error;
		}
		if (ctx.signal?.aborted) return null;

		while (true) {
			if (ctx.signal?.aborted) return null;
			let raw: string | null;
			try {
				raw = await withCancel(ctx.readLine());
			} catch (error) {
				if (isCancelled(error)) return null;
				throw error;
			}
			if (raw === null || ctx.signal?.aborted) return null;
			const input = raw.trim();
			if (!input) continue;
			const lower = input.toLowerCase();

			if (
				lower === "q" ||
				lower === "quit" ||
				lower === "exit" ||
				lower === "/quit" ||
				lower === "/exit" ||
				lower === "/cancel"
			) {
				return null;
			}

			try {
				if (lower === "?" || lower === "h" || lower === "help") {
					ctx.print(
						canInsert
							? "/files actions: <n> open dir or preview file · i [n] insert plain path · p [n] preview · /<query> or s <query> search · .. up · r root · b list · next/prev page · q close"
							: "/files actions: <n> open dir or preview file · i [n] select plain path (non-TTY; prints path) · p [n] preview · /<query> or s <query> search · .. up · r root · b list · next/prev page · q close",
					);
					continue;
				}
				if (lower === ".." || lower === "u" || lower === "up") {
					if (isSearchMode()) {
						await withCancel(loadDirectory(currentDir));
					} else if (!currentDir) {
						ctx.print("Already at workspace root.");
					} else {
						await withCancel(loadDirectory(parentDir(currentDir)));
					}
					continue;
				}
				if (lower === "r" || lower === "root") {
					await withCancel(loadDirectory(""));
					continue;
				}
				if (lower === "b" || lower === "back" || lower === "l" || lower === "list") {
					selectedFile = null;
					printListing();
					continue;
				}
				if (lower === "next" || input === ">") {
					const totalPages = Math.max(1, Math.ceil(entries.length / FILES_PAGE_SIZE));
					if (page + 1 < totalPages) {
						page += 1;
						printListing();
					} else {
						ctx.print("Already on the last page.");
					}
					continue;
				}
				if (lower === "prev" || input === "<") {
					if (page > 0) {
						page -= 1;
						printListing();
					} else {
						ctx.print("Already on the first page.");
					}
					continue;
				}
				if (input.startsWith("/")) {
					const q = input.slice(1).trim();
					if (!q) ctx.print("Provide a search query: /<query> or s <query>");
					else await loadSearch(q);
					continue;
				}
				if (/^(?:search|s)\s+/i.test(input)) {
					const q = input.replace(/^(?:search|s)\s+/i, "").trim();
					if (!q) ctx.print("Provide a search query: s <query>");
					else await loadSearch(q);
					continue;
				}
				if (/^(?:open|cd|d)\s+/i.test(input)) {
					const target = input.replace(/^(?:open|cd|d)\s+/i, "").trim();
					if (!target || target === "." || target === "./") await loadDirectory("");
					else if (target === "..") await loadDirectory(parentDir(currentDir));
					else await loadDirectory(target.replace(/^\.\//, "").replace(/\/+$/, ""));
					continue;
				}
				if (lower === "i" || lower === "insert") {
					if (!selectedFile) {
						ctx.print("No file selected. Use i <number> or preview a file first.");
						continue;
					}
					assertSameWorkspace();
					const safePath = safePathForDraft(selectedFile);
					if (!safePath) {
						ctx.print("Selected path cannot be inserted safely.");
						continue;
					}
					return safePath;
				}
				if (/^(?:insert|i)\s+/i.test(input)) {
					const numStr = input.replace(/^(?:insert|i)\s+/i, "").trim();
					const idx = parseEntryIndex(numStr, entries.length);
					if (idx === null) {
						ctx.print(`Invalid entry number: ${safeInlineText(numStr)}`);
						continue;
					}
					assertSameWorkspace();
					const chosen = safePathForDraft(entries[idx]!.path);
					if (!chosen) {
						ctx.print("Selected path cannot be inserted safely.");
						continue;
					}
					return chosen;
				}
				if (lower === "p" || lower === "preview") {
					if (!selectedFile) {
						ctx.print("No file selected. Use p <number> or enter a file number.");
						continue;
					}
					await previewEntry(selectedFile);
					continue;
				}
				if (/^(?:preview|p)\s+/i.test(input)) {
					const numStr = input.replace(/^(?:preview|p)\s+/i, "").trim();
					const idx = parseEntryIndex(numStr, entries.length);
					if (idx === null) {
						ctx.print(`Invalid entry number: ${safeInlineText(numStr)}`);
						continue;
					}
					const entry = entries[idx]!;
					if (entry.kind === "directory") {
						ctx.print("Entry is a directory; enter its number to browse.");
						continue;
					}
					await previewEntry(entry.path);
					continue;
				}
				if (/^\d+$/.test(input)) {
					const idx = parseEntryIndex(input, entries.length);
					if (idx === null) {
						ctx.print(`Invalid entry number: ${safeInlineText(input)}`);
						continue;
					}
					const entry = entries[idx]!;
					if (entry.kind === "directory") await withCancel(loadDirectory(entry.path));
					else await withCancel(previewEntry(entry.path));
					continue;
				}
				ctx.print("Unknown /files action. Use <n>, i <n>, p <n>, /<query>, .., r, or q.");
			} catch (error) {
				if (isCancelled(error)) return null;
				ctx.print(safeInlineText(error instanceof Error ? error.message : String(error)));
				if (ctx.getSession().sessionDir !== boundSessionDir) return null;
			}
		}
	} finally {
		ctx.setSubprompt(null);
	}
}
