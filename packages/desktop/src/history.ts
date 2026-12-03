import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { convertTranscript, isProcessAlive, isJsonObject, type JsonObject, type ProviderName } from "@freehand/core";
import type { Entry } from "./protocol.js";

const journalLimit = 2 * 1024 * 1024;
const outputLimit = 40_000;

export function readHistory(options: {
	readonly directory: string;
	readonly items: readonly JsonObject[];
	readonly provider: ProviderName;
	readonly checkInterrupted?: boolean;
}): Entry[] {
	const { directory, items, provider } = options;
	const journal = readSlice(join(directory, "log", "journal.jsonl"), journalLimit, "tail");
	const entries: Entry[] = [];
	let pending: Extract<Entry, { kind: "tool" }> | null = null;
	const unfinished: { id: string; command: string; completed: boolean }[] = [];
	let recorded: Set<unknown> | undefined;
	function reportInterrupted() {
		if (!options.checkInterrupted || !unfinished.length) return;
		recorded ??= new Set(convertTranscript(items, provider, "openai-responses")
			.filter((part) => part["type"] === "function_call_output").map((part) => part["call_id"]));
		for (const item of unfinished) {
			if (item.id && recorded.has(item.id)) continue;
			const status = item.completed ? "The journal records a result" : "The command outcome is unknown";
			entries.push({ kind: "note", text: `Interrupted turn. ${status}. Check the worktree before repeating: ${item.command}` });
		}
	}
	if (journal?.clipped) entries.push({ kind: "note", text: "Showing recent activity." });
	for (const line of journal?.text.split("\n") ?? []) {
		const event = parseObject(line);
		if (!event) continue;
		switch (event["kind"]) {
			case "user":
				if (!event["queued"] && !event["context_only"]) {
					reportInterrupted();
					unfinished.length = 0;
					pending = null;
				}
				entries.push({ kind: "user", text: userText(string(event["text"]), event["images"]) });
				if (event["queued"]) entries.push({ kind: "note", text: event["steered"] ? "Delivered to the active response" : "Delivered at the next model request" });
				break;
			case "assistant":
			case "reasoning":
				if (typeof event["text"] === "string" && event["text"]) {
					entries.push({ kind: event["kind"], text: event["text"] });
				}
				break;
			case "tool_call":
				pending = {
					kind: "tool",
					command: string(parseObject(string(event["args"]))?.["command"]),
					output: "",
					status: "No result recorded",
				};
				entries.push(pending);
				unfinished.push({ id: string(event["call_id"]), command: pending.command, completed: false });
				break;
			case "tool_result":
			case "tool_error":
				if (pending) {
					const last = unfinished.at(-1);
					if (last) last.completed = true;
					const status = event["kind"] === "tool_error" ? "Failed" : event["killed"] ? "Timed out" :
						`Exit ${string(event["exit_code"])} · ${string(event["duration_s"])}s`;
					entries[entries.lastIndexOf(pending)] = {
						...pending,
						status,
						output: event["kind"] === "tool_error" ? string(event["error"]) :
							readOutput(directory, event["output"], pending.command),
					};
					pending = null;
				}
				break;
			case "transcript_edit":
				entries.push({ kind: "note", text: `Context edited · ${string(event["items_before"])} → ${string(event["items_after"])} items` });
				break;
			case "interrupt":
				if (pending) {
					entries[entries.lastIndexOf(pending)] = { ...pending, status: "Stopped" };
					pending = null;
				}
				entries.push({ kind: "note", text: "Stopped" });
				break;
			case "turn_end":
				unfinished.length = 0;
				if (event["status"] === "error") entries.push({ kind: "failure", text: string(event["summary"]) });
				break;
		}
	}
	if (options.checkInterrupted && unfinished.length) {
		if (liveOwner(directory) === null) reportInterrupted();
	}

	if (!entries.some((entry) => entry.kind === "user") && !journal?.clipped) {
		const native = readNativeItems(items, provider);
		if (entries.length === 0) return native;
		const first = native.find((entry) => entry.kind === "user");
		if (first) entries.unshift(first);
	}
	return entries;
}

export function liveOwner(directory: string): number | null {
	const data = readSlice(join(directory, ".state", "session.lock"), 4096, "head");
	const lock = data && !data.clipped ? parseObject(data.text) : null;
	const pid = lock?.["pid"];
	return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid) ? pid : null;
}

function readNativeItems(items: readonly JsonObject[], provider: ProviderName): Entry[] {
	const result: Entry[] = [];
	const calls = new Map<string, number>();
	for (const item of convertTranscript(items, provider, "openai-responses")) {
		if (item["role"] === "user" || item["role"] === "assistant") {
			const parts = Array.isArray(item["content"]) ? item["content"].filter(isJsonObject) : [];
			const text = typeof item["content"] === "string" ? item["content"] : parts.map((part) => string(part["text"])).join("");
			const images = parts.filter((part) => part["type"] === "input_image" || part["type"] === "output_image").length;
			if (text || images) result.push({ kind: item["role"], text: userText(text, images) });
		} else if (item["type"] === "function_call" && typeof item["call_id"] === "string") {
			calls.set(item["call_id"], result.length);
			result.push({
				kind: "tool", command: string(parseObject(string(item["arguments"]))?.["command"]),
				output: "", status: "No result recorded",
			});
		} else if (item["type"] === "function_call_output" && typeof item["call_id"] === "string") {
			const index = calls.get(item["call_id"]);
			const entry = index === undefined ? undefined : result[index];
			if (index !== undefined && entry?.kind === "tool") {
				result[index] = { ...entry, output: string(item["output"]).slice(0, outputLimit), status: "Result" };
			}
		}
	}
	return result;
}

function userText(text: string, images: unknown): string {
	const visible = text.startsWith("<context>") && text.includes("</context>")
		? text.slice(text.indexOf("</context>") + "</context>".length).trimStart() : text;
	if (typeof images !== "number" || images < 1) return visible;
	return [visible, images === 1 ? "[1 image]" : `[${images} images]`].filter(Boolean).join("\n");
}

function readOutput(directory: string, source: unknown, command: string): string {
	const outputDir = join(directory, "log", "outputs");
	if (typeof source !== "string" || dirname(resolve(source)) !== outputDir || !/[/\\]t\d+_c\d+\.txt$/.test(source)) return "";
	const output = readSlice(source, outputLimit, "head");
	if (!output) return "";
	const header = `$ ${command}\n`;
	const text = (output.text.startsWith(header) ? output.text.slice(header.length) : output.text).trimEnd();
	return output.clipped ? `${text}\n… Output shortened` : text;
}

function readSlice(path: string, limit: number, edge: "head" | "tail"): { text: string; clipped: boolean } | null {
	try {
		if (!lstatSync(path).isFile()) return null;
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile()) return null;
			const buffer = Buffer.alloc(Math.min(stat.size, limit));
			const offset = edge === "tail" ? Math.max(0, stat.size - limit) : 0;
			const length = readSync(fd, buffer, 0, buffer.length, offset);
			const text = buffer.toString("utf8", 0, length);
			return { text: offset ? text.slice(text.indexOf("\n") + 1) : text, clipped: stat.size > limit };
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}

function parseObject(raw: string): JsonObject | null {
	try {
		const data: unknown = JSON.parse(raw);
		return isJsonObject(data) ? data : null;
	} catch {
		return null;
	}
}

function string(value: unknown): string {
	return typeof value === "string" || typeof value === "number" ? String(value) : "";
}
