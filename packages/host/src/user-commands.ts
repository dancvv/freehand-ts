// Slash commands that expand to user messages: built-ins (/init, /review), skills by name, and Markdown command files.
// Mirrors upstream FreeHand bbf24ccf (src/freehand/usercommands.py).

import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { freehandHome } from "@freehandts/core";
import { discoverSkills, gitRoot, parseSkillFrontMatter } from "./session.js";

const COMMAND_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MAX_COMMAND_FILE_BYTES = 20_000;

export interface BuiltinSlashCommand {
	readonly description: string;
	readonly body: string;
}

export interface UserSlashCommand {
	readonly name: string;
	readonly description: string;
	readonly kind: "builtin" | "skill" | "file";
}

export interface SlashCommandOptions {
	readonly cwd: string;
	readonly project?: boolean;
	readonly homeDir?: string;
	readonly taken?: Iterable<string>;
}

export interface ExpandSlashCommandOptions extends SlashCommandOptions {
	readonly text: string;
}

// Exact upstream FreeHand bbf24ccf built-in message commands (src/freehand/usercommands.py:19-29).
export const BUILTIN_SLASH_COMMANDS: Readonly<Record<string, BuiltinSlashCommand>> = {
	init: {
		description: "write an AGENTS.md for this repository",
		body:
			"Look through this repository and write an AGENTS.md at its root for coding agents that work here: " +
			"how to set it up, build, lint and run the tests (the exact commands), how the code is laid out, and " +
			"the conventions and rules that matter here. Keep it short and specific to this repository. If there " +
			"is an AGENTS.md already, improve it rather than starting over.\n\n$ARGUMENTS",
	},
	review: {
		description: "review the uncommitted changes",
		body:
			"Review my uncommitted changes (`git diff` and `git diff --staged`, and new files) as a careful " +
			"reviewer would: bugs, missed cases, and anything that does not do what it seems to mean, most " +
			"important first, each with the file and line. Do not change any file.\n\n$ARGUMENTS",
	},
};

interface InternalSlashCommand extends UserSlashCommand {
	readonly path: string;
}

function stripFrontMatter(text: string): string {
	const lines = text.split(/\r?\n/);
	if (lines.length > 0 && lines[0]?.trim() === "---") {
		for (let i = 1; i < lines.length; i += 1) {
			if (lines[i]?.trim() === "---") {
				return lines.slice(i + 1).join("\n");
			}
		}
	}
	return text;
}

function firstLineDescription(text: string): string {
	for (const line of stripFrontMatter(text).split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed) return trimmed.replace(/^#+\s*/, "").trim();
	}
	return "";
}

function readUtf8BoundedSync(filePath: string, maxBytes: number): string {
	const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		const info = fstatSync(fd);
		if (!info.isFile()) throw new Error("Not a regular file.");
		const length = Math.min(info.size, maxBytes);
		const buffer = Buffer.alloc(length);
		let offset = 0;
		while (offset < length) {
			const read = readSync(fd, buffer, offset, length - offset, offset);
			if (read <= 0) break;
			offset += read;
		}
		return buffer.subarray(0, offset).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

/**
 * Slash command Markdown directories from lowest to highest precedence (later entries override earlier ones).
 * Project-local directories are only included when `project !== false` (trusted workspaces).
 * Precedence within each base (git root, then cwd): `.freehand/commands` < `.freehandts/commands`.
 */
export function commandDirs(
	cwd: string,
	options?: { readonly project?: boolean; readonly homeDir?: string },
): string[] {
	const homeDir = options?.homeDir ?? freehandHome();
	const project = options?.project ?? true;
	const dirs = [join(homeDir, "commands")];
	if (project && cwd) {
		const resolved = resolve(cwd);
		const bases = [...new Set([gitRoot(resolved) ?? resolved, resolved])];
		for (const base of bases) {
			dirs.push(
				join(base, ".freehand", "commands"),
				join(base, ".freehandts", "commands"),
			);
		}
	}
	return dirs;
}

function normalizeTaken(taken?: Iterable<string>): ReadonlySet<string> {
	const out = new Set<string>();
	if (!taken) return out;
	for (const entry of taken) {
		out.add(entry.replace(/^\/+/, "").toLowerCase());
	}
	return out;
}

function collectSlashCommands(options: SlashCommandOptions): InternalSlashCommand[] {
	const homeDir = options.homeDir ?? freehandHome();
	const project = options.project ?? true;
	const found = new Map<string, InternalSlashCommand>();
	for (const [name, spec] of Object.entries(BUILTIN_SLASH_COMMANDS)) {
		found.set(name, { name, description: spec.description, kind: "builtin", path: "" });
	}
	const searchCwd = options.cwd || homeDir;
	for (const skill of discoverSkills(searchCwd, { project, homeDir })) {
		const name = skill.name.toLowerCase();
		if (!COMMAND_NAME_RE.test(name)) continue;
		found.set(name, {
			name,
			description: (skill.description || "a skill").slice(0, 200),
			kind: "skill",
			path: skill.path,
		});
	}
	for (const root of commandDirs(searchCwd, { project, homeDir })) {
		let entries: string[];
		try {
			if (!statSync(root).isDirectory()) continue;
			entries = readdirSync(root).filter((entry) => entry.toLowerCase().endsWith(".md")).sort();
		} catch {
			continue;
		}
		for (const entry of entries) {
			const stem = entry.slice(0, -3).toLowerCase();
			if (!COMMAND_NAME_RE.test(stem)) continue;
			const fullPath = join(root, entry);
			let raw: string;
			try {
				raw = readUtf8BoundedSync(fullPath, MAX_COMMAND_FILE_BYTES);
			} catch {
				continue;
			}
			const meta = parseSkillFrontMatter(raw);
			const about = meta["description"] || firstLineDescription(raw);
			found.set(stem, {
				name: stem,
				description: about.replace(/\s+/g, " ").trim().slice(0, 200),
				kind: "file",
				path: fullPath,
			});
		}
	}
	const taken = normalizeTaken(options.taken);
	return [...found.values()]
		.filter((cmd) => !taken.has(cmd.name))
		.sort((a, b) => a.name.localeCompare(b.name));
}

export function discoverSlashCommands(options: SlashCommandOptions): UserSlashCommand[] {
	return collectSlashCommands(options).map(({ name, description, kind }) => ({ name, description, kind }));
}

export function expandSlashCommand(options: ExpandSlashCommandOptions): string | null {
	if (!options.text.startsWith("/")) return null;
	const match = options.text.trimEnd().match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
	if (!match) return null;
	const name = match[1]!.toLowerCase();
	const args = (match[2] ?? "").trim();
	const command = collectSlashCommands(options).find((item) => item.name === name);
	if (!command) return null;
	let body: string;
	if (command.kind === "builtin") {
		const builtin = BUILTIN_SLASH_COMMANDS[name];
		if (!builtin) return null;
		body = builtin.body;
	} else if (command.kind === "skill") {
		body = `Use the \`${name}\` skill: read ${command.path} first and follow it.\n\n$ARGUMENTS`;
	} else {
		try {
			body = stripFrontMatter(readFileSync(command.path, "utf8"));
		} catch {
			return null;
		}
	}
	if (body.includes("$ARGUMENTS")) {
		body = body.replaceAll("$ARGUMENTS", () => args);
	} else if (args) {
		body = `${body.trimEnd()}\n\n${args}`;
	}
	return body.trim();
}
