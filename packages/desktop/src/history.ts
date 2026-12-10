import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { convertTranscript, imageMime, isProcessAlive, isJsonObject, withoutContextPrefix, type JsonObject, type ProviderName } from "@freehandts/core";
import { alignMessageRecords } from "@freehandts/host";
import { listStoredImages, readMessageRecords } from "@freehandts/sdk";
import type { Entry, SessionImageRef, ToolState } from "./protocol.js";

const journalLimit = 2 * 1024 * 1024;
const rewindJournalLimit = 32 * 1024 * 1024;
export const TOOL_OUTPUT_PREVIEW_LIMIT = 40_000;
const fullToolOutputLimit = 10 * 1024 * 1024;
const MAX_STORED_IMAGE_BYTES = 20 * 1024 * 1024;
const OUTPUT_FILE_RE = /^t\d+_c\d+\.txt$/;
const SAFE_STORED_IMAGE_RE = /^[0-9a-zA-Z._-]{1,120}$/;

export function normalizeToolDescription(value: unknown): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 120) : "";
}

export function validOutputFileName(directory: string, source: unknown): string | undefined {
	if (typeof source !== "string") return undefined;
	const outputDir = resolve(join(directory, "log", "outputs"));
	const resolved = resolve(source);
	if (dirname(resolved) !== outputDir) return undefined;
	const name = basename(resolved);
	return OUTPUT_FILE_RE.test(name) ? name : undefined;
}

export function readToolOutputLog(directory: string, file: unknown): {
	readonly file: string;
	readonly text: string;
	readonly bytes: number;
	readonly truncated: boolean;
} {
	if (typeof file !== "string" || !OUTPUT_FILE_RE.test(file)) {
		throw new Error("Invalid Bash log filename.");
	}
	const outputDir = resolve(join(directory, "log", "outputs"));
	const target = resolve(join(outputDir, file));
	if (dirname(target) !== outputDir) {
		throw new Error("Invalid Bash log path.");
	}
	const result = readSlice(target, fullToolOutputLimit, "head");
	if (!result) {
		throw new Error("This command's full log is no longer available.");
	}
	return { file, text: result.text, bytes: result.size, truncated: result.clipped };
}

export function readStoredSessionImage(
	directory: string,
	file: unknown,
): { readonly mime: string; readonly dataUrl: string; readonly name: string } {
	if (typeof file !== "string" || !SAFE_STORED_IMAGE_RE.test(file) || file.includes("..")) {
		throw new Error("Invalid session image reference.");
	}
	const imagesDir = resolve(join(directory, "images"));
	const target = resolve(join(imagesDir, file));
	if (dirname(target) !== imagesDir) {
		throw new Error("Invalid session image path.");
	}
	let bytes: Buffer;
	try {
		if (!lstatSync(target).isFile()) {
			throw new Error("This session image is unavailable.");
		}
		const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_STORED_IMAGE_BYTES) {
				throw new Error("This session image is unavailable.");
			}
			bytes = Buffer.alloc(stat.size);
			let offset = 0;
			while (offset < stat.size) {
				const count = readSync(fd, bytes, offset, stat.size - offset, offset);
				if (!count) throw new Error("This session image changed while reading.");
				offset += count;
			}
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		if (error instanceof Error && /unavailable|changed|Invalid/.test(error.message)) throw error;
		throw new Error("This session image is unavailable.");
	}
	const mime = imageMime(bytes);
	if (!mime) {
		throw new Error("That file is not a supported raster image.");
	}
	return {
		mime,
		dataUrl: `data:${mime};base64,${bytes.toString("base64")}`,
		name: file,
	};
}

interface AskedUserImageMeta {
	entryIndex: number;
	readonly rawText: string;
	readonly text: string;
	readonly ts: number | null;
	readonly imagesCount: number;
	readonly matcherImages: number | undefined;
	readonly sequentialPictures: readonly string[];
}

function attachAlignedUserImages(options: {
	readonly directory: string;
	readonly entries: Entry[];
	readonly askedUsers: readonly AskedUserImageMeta[];
	readonly storedImages: readonly string[];
	readonly allowSequentialFallback: boolean;
}): void {
	const { directory, entries, askedUsers, storedImages, allowSequentialFallback } = options;
	if (askedUsers.length === 0 || storedImages.length === 0) return;

	const storedSet = new Set(storedImages);
	const records = readMessageRecords(directory);
	const alignment = alignMessageRecords(
		askedUsers.map((entry) => ({
			text: entry.text,
			rawText: entry.rawText,
			ts: entry.ts,
			...(entry.matcherImages !== undefined ? { images: entry.matcherImages } : {}),
		})),
		records,
	);
	const claimedPictures = new Set<string>();
	let hasModernRecords = false;
	for (const rec of records) {
		if (rec.pictures !== undefined || rec.items !== undefined) hasModernRecords = true;
		for (const name of rec.pictures ?? []) claimedPictures.add(name);
	}

	for (let n = 0; n < askedUsers.length; n += 1) {
		const meta = askedUsers[n]!;
		const aligned = alignment.users[n];
		const record = aligned && !aligned.ambiguous ? aligned.record : null;
		let pictures: readonly string[];
		if (!aligned || aligned.ambiguous) {
			pictures = [];
		} else if (record !== null && (record.pictures !== undefined || record.items !== undefined)) {
			pictures = (record.pictures ?? []).filter((name) => storedSet.has(name));
		} else if (record === null && hasModernRecords) {
			pictures = [];
		} else if (!allowSequentialFallback) {
			pictures = [];
		} else {
			pictures = meta.sequentialPictures.filter((name) => storedSet.has(name) && !claimedPictures.has(name));
		}
		if (pictures.length === 0) continue;
		const existing = entries[meta.entryIndex];
		if (!existing || existing.kind !== "user") continue;
		const refs: SessionImageRef[] = pictures.map((file) => ({ kind: "stored", file, name: file }));
		entries[meta.entryIndex] = {
			kind: "user",
			text: withoutContextPrefix(meta.rawText),
			images: refs,
		};
	}
}

export interface HistoryAnchor {
	readonly n: number;
	readonly entryIndex: number;
	readonly replyEntryIndex: number | null;
	readonly text: string;
	readonly imagesCount: number;
	readonly ts: number | null;
}

export interface HistoryReplay {
	readonly entries: Entry[];
	readonly anchors: readonly HistoryAnchor[];
	readonly latestFailureIndex: number | null;
	readonly interrupted: boolean;
}

export function readHistory(options: {
	readonly directory: string;
	readonly items: readonly JsonObject[];
	readonly provider: ProviderName;
	readonly checkInterrupted?: boolean;
	readonly persistedStatus?: string;
}): Entry[] {
	return readHistoryReplay(options).entries;
}

export function readHistoryReplay(options: {
	readonly directory: string;
	readonly items: readonly JsonObject[];
	readonly provider: ProviderName;
	readonly checkInterrupted?: boolean;
	readonly persistedStatus?: string;
}): HistoryReplay {
	const { directory, items, provider } = options;
	const journalPath = join(directory, "log", "journal.jsonl");
	let journal = readSlice(journalPath, journalLimit, "tail");
	if (journal?.clipped && journal.text.includes('"rewind"')) {
		journal = readSlice(journalPath, rewindJournalLimit, "tail");
	}
	const entries: Entry[] = [];
	const storedImages = listStoredImages(directory);
	let storedCursor = 0;
	const askedUsers: AskedUserImageMeta[] = [];
	const anchors: {
		n: number;
		entryIndex: number;
		replyEntryIndex: number | null;
		text: string;
		imagesCount: number;
		ts: number | null;
	}[] = [];
	let pending: Extract<Entry, { kind: "tool" }> | null = null;
	const unfinished: { id: string; command: string; completed: boolean }[] = [];
	let recorded: Set<unknown> | undefined;
	let sawUser = false;
	let sawRewind = false;
	let openTurn: "none" | "user" | "tool" | "assistant" = "none";
	let interrupted = false;

	function reportInterrupted(markCurrent: boolean) {
		if (!options.checkInterrupted || !unfinished.length) return;
		recorded ??= new Set(convertTranscript(items, provider, "openai-responses")
			.filter((part) => part["type"] === "function_call_output").map((part) => part["call_id"]));
		for (const item of unfinished) {
			if (item.id && recorded.has(item.id)) continue;
			const status = item.completed ? "The journal records a result" : "The command outcome is unknown";
			entries.push({ kind: "note", text: `Interrupted turn. ${status}. Check the worktree before repeating: ${item.command}` });
			if (markCurrent) interrupted = true;
		}
	}
	if (journal?.clipped) entries.push({ kind: "note", text: "Showing recent activity." });
	for (const line of journal?.text.split("\n") ?? []) {
		const event = parseObject(line);
		if (!event) continue;
		switch (event["kind"]) {
			case "user": {
				const rawText = string(event["text"]);
				const imagesRaw = event["images"];
				const imagesCount = typeof imagesRaw === "number" && Number.isInteger(imagesRaw) && imagesRaw > 0
					? imagesRaw : 0;
				const matcherImages = typeof imagesRaw === "number" && Number.isInteger(imagesRaw) && imagesRaw >= 0
					? imagesRaw : undefined;
				const isAsked = !event["queued"] && !event["context_only"];
				if (isAsked) {
					reportInterrupted(false);
					unfinished.length = 0;
					pending = null;
					sawUser = true;
					openTurn = "user";
					const sequentialPictures: string[] = [];
					for (let k = 0; k < imagesCount && storedCursor < storedImages.length; k += 1) {
						sequentialPictures.push(storedImages[storedCursor++]!);
					}
					const ts = typeof event["ts"] === "number" && Number.isFinite(event["ts"]) ? event["ts"] : null;
					const visibleTrimmed = withoutContextPrefix(rawText).trim();
					askedUsers.push({
						entryIndex: entries.length,
						rawText,
						text: visibleTrimmed,
						ts,
						imagesCount,
						matcherImages,
						sequentialPictures,
					});
					anchors.push({
						n: anchors.length,
						entryIndex: entries.length,
						replyEntryIndex: null,
						text: visibleTrimmed,
						imagesCount,
						ts,
					});
				} else if (event["queued"]) {
					openTurn = "user";
				}
				entries.push({ kind: "user", text: userText(rawText, event["images"]) });
				if (event["queued"]) entries.push({ kind: "note", text: event["steered"] ? "Delivered to the active response" : "Delivered at the next model request" });
				break;
			}
			case "assistant":
				if (typeof event["text"] === "string" && event["text"]) {
					// A subsequent assistant reply proves earlier tool calls in this turn were already consumed by the model;
					// interactive success settles meta to idle without a turn_end.
					unfinished.length = 0;
					openTurn = "assistant";
					entries.push({ kind: "assistant", text: event["text"] });
					if (anchors.length > 0) {
						anchors[anchors.length - 1]!.replyEntryIndex = entries.length - 1;
					}
				}
				break;
			case "reasoning":
				// Official FreeHand web/app.js keeps reasoning in session data, not in the conversation UI.
				break;
			case "tool_call": {
				openTurn = "tool";
				const parsedArgs = parseObject(string(event["args"]));
				const description = normalizeToolDescription(parsedArgs?.["description"]);
				pending = {
					kind: "tool",
					command: string(parsedArgs?.["command"]),
					...(description ? { description } : {}),
					output: "",
					status: "No result recorded",
					state: "no_result",
				};
				entries.push(pending);
				unfinished.push({ id: string(event["call_id"]), command: pending.command, completed: false });
				break;
			}
			case "tool_result":
			case "tool_error":
				if (pending) {
					const last = unfinished.at(-1);
					if (last) last.completed = true;
					let state: ToolState;
					let status: string;
					if (event["kind"] === "tool_error") {
						state = "failed";
						status = "Failed";
					} else if (event["killed"]) {
						state = "timed_out";
						status = "Timed out";
					} else {
						const exitCode = event["exit_code"];
						const ok = exitCode === 0;
						state = ok ? "ok" : "failed";
						status = `Exit ${string(exitCode)} · ${string(event["duration_s"])}s`;
					}
					const preview = event["kind"] === "tool_error"
						? { text: string(event["error"]), truncated: false as const }
						: readToolOutputPreview(directory, event["output"], pending.command);
					entries[entries.lastIndexOf(pending)] = {
						...pending,
						status,
						state,
						output: preview.text,
						...("outputFile" in preview && preview.outputFile ? { outputFile: preview.outputFile } : {}),
						...(preview.truncated ? { truncated: true } : {}),
					};
					pending = null;
				}
				break;
			case "transcript_edit":
				entries.push({ kind: "note", text: `Context edited · ${string(event["items_before"])} → ${string(event["items_after"])} items` });
				break;
			case "interrupt":
				if (pending) {
					entries[entries.lastIndexOf(pending)] = { ...pending, status: "Stopped", state: "stopped" };
					pending = null;
				}
				unfinished.length = 0;
				openTurn = "none";
				entries.push({ kind: "note", text: "Stopped" });
				break;
			case "rewind": {
				sawRewind = true;
				const users = typeof event["users"] === "number" && Number.isInteger(event["users"]) && event["users"] >= 0
					? event["users"] : 0;
				const cut = users < anchors.length ? anchors[users]!.entryIndex : entries.length;
				entries.length = cut;
				anchors.length = Math.min(users, anchors.length);
				askedUsers.length = Math.min(users, askedUsers.length);
				pending = null;
				unfinished.length = 0;
				openTurn = "none";
				break;
			}
			case "compaction":
				unfinished.length = 0;
				break;
			case "refusal":
				unfinished.length = 0;
				openTurn = "none";
				break;
			case "finish":
				unfinished.length = 0;
				openTurn = "none";
				break;
			case "turn_end":
				unfinished.length = 0;
				openTurn = "none";
				if (event["status"] === "error") entries.push({ kind: "failure", text: string(event["summary"]) });
				break;
		}
	}
	if (options.checkInterrupted && liveOwner(directory) === null) {
		if (unfinished.length) reportInterrupted(true);
		if (!interrupted) {
			const persisted = typeof options.persistedStatus === "string" ? options.persistedStatus : "";
			const durableSettled = persisted !== "" && persisted !== "running";
			const incompleteTurn =
				openTurn === "user" ||
				(openTurn === "tool" && !durableSettled) ||
				(openTurn === "assistant" && persisted === "running");
			if (incompleteTurn) {
				interrupted = true;
				entries.push({
					kind: "note",
					text: "Interrupted turn before reply completed. Check the conversation and worktree before sending again.",
				});
			}
		}
	}

	if (!sawUser && !sawRewind && !journal?.clipped) {
		const native = readNativeReplay(items, provider, storedImages);
		if (entries.length === 0) {
			attachAlignedUserImages({
				directory,
				entries: native.replay.entries,
				askedUsers: native.askedUsers,
				storedImages,
				allowSequentialFallback: true,
			});
			return native.replay;
		}
		const first = native.replay.entries.find((entry) => entry.kind === "user");
		if (first) {
			entries.unshift(first);
			for (const meta of askedUsers) meta.entryIndex += 1;
			const firstMeta = native.askedUsers[0];
			if (firstMeta) {
				askedUsers.unshift({ ...firstMeta, entryIndex: 0 });
			}
			const firstAnchor = native.replay.anchors[0];
			if (firstAnchor) {
				const lastAssistant = entries.findLastIndex((entry) => entry.kind === "assistant");
				anchors.unshift({
					n: 0,
					entryIndex: 0,
					replyEntryIndex: lastAssistant > 0 ? lastAssistant : null,
					text: firstAnchor.text,
					imagesCount: firstAnchor.imagesCount,
					ts: null,
				});
			}
		}
	}
	attachAlignedUserImages({
		directory,
		entries,
		askedUsers,
		storedImages,
		allowSequentialFallback: !journal?.clipped,
	});
	const last = entries.at(-1);
	return {
		entries,
		anchors,
		latestFailureIndex: last?.kind === "failure" ? entries.length - 1 : null,
		interrupted,
	};
}

export function liveOwner(directory: string): number | null {
	const data = readSlice(join(directory, ".state", "session.lock"), 4096, "head");
	const lock = data && !data.clipped ? parseObject(data.text) : null;
	const pid = lock?.["pid"];
	return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid) ? pid : null;
}

function readNativeReplay(
	items: readonly JsonObject[],
	provider: ProviderName,
	storedImages: readonly string[],
): { readonly replay: HistoryReplay; readonly askedUsers: AskedUserImageMeta[] } {
	const result: Entry[] = [];
	const askedUsers: AskedUserImageMeta[] = [];
	let storedCursor = 0;
	const anchors: {
		n: number;
		entryIndex: number;
		replyEntryIndex: number | null;
		text: string;
		imagesCount: number;
		ts: number | null;
	}[] = [];
	const calls = new Map<string, number>();
	for (const item of convertTranscript(items, provider, "openai-responses")) {
		if (item["role"] === "user" || item["role"] === "assistant") {
			const parts = Array.isArray(item["content"]) ? item["content"].filter(isJsonObject) : [];
			const text = typeof item["content"] === "string" ? item["content"] : parts.map((part) => string(part["text"])).join("");
			const images = parts.filter((part) => part["type"] === "input_image" || part["type"] === "output_image").length;
			if (text || images) {
				if (item["role"] === "user" && !text.trimStart().startsWith("[harness]")) {
					const sequentialPictures: string[] = [];
					for (let k = 0; k < images && storedCursor < storedImages.length; k += 1) {
						sequentialPictures.push(storedImages[storedCursor++]!);
					}
					const visibleTrimmed = withoutContextPrefix(text).trim();
					askedUsers.push({
						entryIndex: result.length,
						rawText: text,
						text: visibleTrimmed,
						ts: null,
						imagesCount: images,
						matcherImages: undefined,
						sequentialPictures,
					});
					anchors.push({
						n: anchors.length,
						entryIndex: result.length,
						replyEntryIndex: null,
						text: visibleTrimmed,
						imagesCount: images,
						ts: null,
					});
				}
				result.push({ kind: item["role"], text: userText(text, images) });
				if (item["role"] === "assistant" && anchors.length > 0) {
					anchors[anchors.length - 1]!.replyEntryIndex = result.length - 1;
				}
			}
		} else if (item["type"] === "function_call" && typeof item["call_id"] === "string") {
			calls.set(item["call_id"], result.length);
			const parsedArgs = parseObject(string(item["arguments"]));
			const description = normalizeToolDescription(parsedArgs?.["description"]);
			result.push({
				kind: "tool",
				command: string(parsedArgs?.["command"]),
				...(description ? { description } : {}),
				output: "",
				status: "No result recorded",
				state: "no_result",
			});
		} else if (item["type"] === "function_call_output" && typeof item["call_id"] === "string") {
			const index = calls.get(item["call_id"]);
			const entry = index === undefined ? undefined : result[index];
			if (index !== undefined && entry?.kind === "tool") {
				const raw = string(item["output"]);
				const clipped = raw.length > TOOL_OUTPUT_PREVIEW_LIMIT;
				result[index] = {
					...entry,
					output: raw.slice(0, TOOL_OUTPUT_PREVIEW_LIMIT),
					status: "Result",
					...(clipped ? { truncated: true } : {}),
				};
			}
		}
	}
	return {
		replay: { entries: result, anchors, latestFailureIndex: null, interrupted: false },
		askedUsers,
	};
}

function userText(text: string, images: unknown): string {
	const visible = withoutContextPrefix(text);
	if (typeof images !== "number" || images < 1) return visible;
	return [visible, images === 1 ? "[1 image]" : `[${images} images]`].filter(Boolean).join("\n");
}

export function readToolOutputPreview(
	directory: string,
	source: unknown,
	command: string,
): { readonly text: string; readonly outputFile?: string; readonly truncated: boolean; readonly found: boolean } {
	const outputFile = validOutputFileName(directory, source);
	if (!outputFile || typeof source !== "string") return { text: "", truncated: false, found: false };
	const output = readSlice(source, TOOL_OUTPUT_PREVIEW_LIMIT, "head");
	if (!output) return { text: "", truncated: false, found: false };
	const header = `$ ${command}\n`;
	const text = (output.text.startsWith(header) ? output.text.slice(header.length) : output.text).trimEnd();
	return {
		text: output.clipped ? `${text}\n… Output shortened` : text,
		outputFile,
		truncated: output.clipped,
		found: true,
	};
}

function readSlice(path: string, limit: number, edge: "head" | "tail"): { text: string; clipped: boolean; size: number } | null {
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
			return { text: offset ? text.slice(text.indexOf("\n") + 1) : text, clipped: stat.size > limit, size: stat.size };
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
