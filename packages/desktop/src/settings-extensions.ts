import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { isJsonObject, type JsonObject, type MutableJsonObject } from "@freehandts/core";
import {
	configuredMcpServers,
	parseSkillFrontMatter,
	readSettings,
	withSettingsLock,
	writeSettings,
	type McpServerSpec,
} from "@freehandts/host";
import type { McpMutation, McpServerView, SkillMutation, UserSkill } from "./protocol.js";

const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/;
const MCP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/;
const MAX_SKILL_BYTES = 1_000_000;

function skillsRoot(homeDir: string): string {
	return join(homeDir, "skills");
}

function isSymlink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

export function listUserSkills(homeDir: string): UserSkill[] {
	const root = skillsRoot(homeDir);
	if (!existsSync(root) || isSymlink(root)) return [];
	let entries: string[];
	try {
		entries = readdirSync(root).sort();
	} catch {
		return [];
	}
	const items: UserSkill[] = [];
	for (const name of entries) {
		if (!SKILL_NAME_RE.test(name)) continue;
		const folder = join(root, name);
		const file = join(folder, "SKILL.md");
		try {
			if (isSymlink(folder) || isSymlink(file)) continue;
			const st = lstatSync(file);
			if (!st.isFile() || st.size > MAX_SKILL_BYTES) continue;
			const text = readFileSync(file, "utf8");
			const front = parseSkillFrontMatter(text.slice(0, 8000));
			items.push({
				name,
				description: (front["description"] ?? "").replace(/\s+/g, " ").trim().slice(0, 500),
				text,
				path: file,
			});
		} catch {
			continue;
		}
	}
	return items;
}

export function applyUserSkillMutation(homeDir: string, mutation: SkillMutation): void {
	const name = mutation.name;
	if (!SKILL_NAME_RE.test(name)) {
		throw new Error("Use letters, numbers, dots, underscores or dashes for the skill name.");
	}
	const root = resolve(skillsRoot(homeDir));
	if (existsSync(root) && isSymlink(root)) {
		throw new Error("Invalid skill folder.");
	}
	const folder = resolve(root, name);
	if (resolve(folder, "..") !== root || isSymlink(folder)) {
		throw new Error("Invalid skill folder.");
	}
	const target = join(folder, "SKILL.md");
	if (isSymlink(target)) {
		throw new Error("A linked skill cannot be edited here.");
	}
	if (mutation.operation === "remove") {
		if (mutation.confirm !== true) throw new Error("Confirm removal.");
		if (!existsSync(target)) throw new Error("Skill not found.");
		unlinkSync(target);
		try {
			if (readdirSync(folder).length === 0) rmdirSync(folder);
		} catch {
			// Leave directory if it contains other files.
		}
		return;
	}
	const bytes = Buffer.byteLength(mutation.text, "utf8");
	if (bytes <= 0 || bytes > MAX_SKILL_BYTES) {
		throw new Error("Skill text is empty or too large.");
	}
	if (existsSync(target) && mutation.replace !== true) {
		throw new Error("This skill exists. Confirm replacement.");
	}
	mkdirSync(folder, { recursive: true });
	const tmp = join(folder, `.SKILL.md.${process.pid}.${randomUUID().slice(0, 6)}.tmp`);
	writeFileSync(tmp, mutation.text, "utf8");
	renameSync(tmp, target);
}

export function splitShellArgs(input: string): string[] {
	const out: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	let hasToken = false;
	for (let i = 0; i < input.length; i += 1) {
		const ch = input[i]!;
		if (escaped) {
			current += ch;
			escaped = false;
			hasToken = true;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = null;
			else if (ch === "\\") escaped = true;
			else current += ch;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			hasToken = true;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
		} else if (/\s/.test(ch)) {
			if (hasToken) {
				out.push(current);
				current = "";
				hasToken = false;
			}
		} else {
			current += ch;
			hasToken = true;
		}
	}
	if (escaped || quote !== null) {
		throw new Error("Check the quotes in the MCP command or pairs.");
	}
	if (hasToken) out.push(current);
	return out;
}

export function parseKeyValuePairs(input: string): Record<string, string> {
	const trimmed = input.trim();
	if (!trimmed) return {};
	const tokens = splitShellArgs(trimmed);
	const out: Record<string, string> = {};
	for (const token of tokens) {
		const idx = token.indexOf("=");
		if (idx <= 0) {
			throw new Error("Use NAME=VALUE for each entry.");
		}
		const key = token.slice(0, idx);
		const value = token.slice(idx + 1);
		out[key] = value;
	}
	return out;
}

function formatPairsLine(record: Readonly<Record<string, string>> | undefined): string {
	if (!record) return "";
	return Object.entries(record)
		.map(([k, v]) => (/\s|["'\\]/.test(v) ? `${k}=${JSON.stringify(v)}` : `${k}=${v}`))
		.join(" ");
}

function formatCommandLine(spec: McpServerSpec): string {
	if (!spec.command) return "";
	const parts = [spec.command, ...(spec.args ?? [])];
	return parts.map((part) => (/\s|["'\\]/.test(part) ? JSON.stringify(part) : part)).join(" ");
}

export function listMcpServers(settings: JsonObject): McpServerView[] {
	const configured = configuredMcpServers(settings);
	return Object.entries(configured)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, spec]) => ({
			name,
			transport: typeof spec.url === "string" && spec.url ? "http" : "stdio",
			commandLine: formatCommandLine(spec),
			url: spec.url ?? "",
			pairsLine: formatPairsLine(spec.url ? spec.headers : spec.env),
			persistent: Boolean(spec.persistent),
		}));
}

function validateMcpUrl(raw: string): string {
	const trimmed = raw.trim();
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error("Give the command that starts the server, or its http(s) address.");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("Give the command that starts the server, or its http(s) address.");
	}
	return trimmed;
}

export async function applyMcpMutation(homeDir: string, mutation: McpMutation): Promise<void> {
	const name = mutation.name;
	if (!MCP_NAME_RE.test(name)) {
		throw new Error("A server's name is letters, digits, `_`, `.` and `-`.");
	}
	await withSettingsLock(() => {
		const data = readSettings(homeDir);
		const rawServers = isJsonObject(data["mcp_servers"]) ? { ...data["mcp_servers"] } : {};
		if (mutation.operation === "remove") {
			if (mutation.confirm !== true) throw new Error("Confirm removal.");
			delete rawServers[name];
			if (Object.keys(rawServers).length > 0) data["mcp_servers"] = rawServers;
			else delete data["mcp_servers"];
			writeSettings(data, homeDir);
			return;
		}
		const pairs = parseKeyValuePairs(mutation.pairsLine ?? "");
		const url = (mutation.url ?? "").trim();
		const commandLine = (mutation.commandLine ?? "").trim();
		let spec: MutableJsonObject;
		if (url) {
			const validUrl = validateMcpUrl(url);
			spec = {
				url: validUrl,
				...(Object.keys(pairs).length > 0 ? { headers: pairs } : {}),
			};
		} else if (commandLine) {
			const argv = splitShellArgs(commandLine);
			if (argv.length === 0) {
				throw new Error("Give the command that starts the server, or its http(s) address.");
			}
			spec = {
				command: argv[0]!,
				args: argv.slice(1),
				...(Object.keys(pairs).length > 0 ? { env: pairs } : {}),
				...(mutation.persistent ? { persistent: true } : {}),
			};
		} else {
			throw new Error("Give the command that starts the server, or its http(s) address.");
		}
		rawServers[name] = spec;
		data["mcp_servers"] = rawServers;
		writeSettings(data, homeDir);
	}, homeDir);
}
