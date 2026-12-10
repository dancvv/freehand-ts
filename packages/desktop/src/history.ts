import { join } from "node:path";
import { convertTranscript, isProcessAlive, isJsonObject, withoutContextPrefix, type JsonObject, type ProviderName } from "@freehandts/core";
import {
	alignMessageRecords,
	alignTranscriptUserItems,
	normalizeTranscriptItems,
	readBoundedSessionFile,
	readBoundedSessionJournal,
	readRegularFileSlice,
	readSessionRasterImage,
	readTranscriptInlineImages,
	resolveSessionToolOutputPath,
	SESSION_TOOL_OUTPUT_FILE_RE,
} from "@freehandts/host";
import { listStoredImages, readMessageRecords } from "@freehandts/sdk";
import type { Entry, SessionImageRef, ToolState } from "./protocol.js";

export const TOOL_OUTPUT_PREVIEW_LIMIT = 40_000;
const fullToolOutputLimit = 10 * 1024 * 1024;
const MAX_STORED_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_TRANSCRIPT_ITEM_INDEX = 100_000;
const MAX_TRANSCRIPT_IMAGE_INDEX = 1_000;
const SAFE_STORED_IMAGE_RE = /^[0-9a-zA-Z._-]{1,120}$/;

export function normalizeToolDescription(value: unknown): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 120) : "";
}

export function validOutputFileName(directory: string, source: unknown): string | undefined {
	return resolveSessionToolOutputPath(directory, source)?.fileName;
}

export function readToolOutputLog(directory: string, file: unknown): {
	readonly file: string;
	readonly text: string;
	readonly bytes: number;
	readonly truncated: boolean;
} {
	if (typeof file !== "string" || !SESSION_TOOL_OUTPUT_FILE_RE.test(file)) {
		throw new Error("Invalid Bash log filename.");
	}
	const loc = resolveSessionToolOutputPath(directory, join(directory, "log", "outputs", file));
	if (!loc) {
		throw new Error("This command's full log is no longer available.");
	}
	const result = readRegularFileSlice(loc.path, fullToolOutputLimit, "head");
	if (!result) {
		throw new Error("This command's full log is no longer available.");
	}
	return { file: loc.fileName, text: result.text, bytes: result.size, truncated: result.clipped };
}

export function readStoredSessionImage(
	directory: string,
	file: unknown,
): { readonly mime: string; readonly dataUrl: string; readonly name: string } {
	if (typeof file !== "string" || !SAFE_STORED_IMAGE_RE.test(file) || file.includes("..")) {
		throw new Error("Invalid session image reference.");
	}
	const image = readSessionRasterImage(directory, file, MAX_STORED_IMAGE_BYTES);
	if (!image) throw new Error("This session image is unavailable.");
	return { mime: image.mimeType, dataUrl: `data:${image.mimeType};base64,${image.data}`, name: file };
}

function mimeExtension(mime: string): string {
	switch (mime) {
		case "image/png":
			return "png";
		case "image/jpeg":
			return "jpg";
		case "image/gif":
			return "gif";
		case "image/webp":
			return "webp";
		default:
			return "img";
	}
}

function readBoundedTranscriptItems(directory: string): JsonObject[] | null {
	const bytes = readBoundedSessionFile(join(directory, "transcript.json"), MAX_TRANSCRIPT_BYTES + 1);
	if (!bytes?.length || bytes.length > MAX_TRANSCRIPT_BYTES) return null;
	try {
		return normalizeTranscriptItems(JSON.parse(bytes.toString("utf8")));
	} catch {
		return null;
	}
}

export function readTranscriptSessionImage(
	directory: string,
	itemIndex: unknown,
	imageIndex: unknown,
	requestedName?: string,
): { readonly mime: string; readonly dataUrl: string; readonly name: string } {
	if (
		typeof itemIndex !== "number" ||
		!Number.isSafeInteger(itemIndex) ||
		itemIndex < 0 ||
		itemIndex >= MAX_TRANSCRIPT_ITEM_INDEX ||
		typeof imageIndex !== "number" ||
		!Number.isSafeInteger(imageIndex) ||
		imageIndex < 0 ||
		imageIndex >= MAX_TRANSCRIPT_IMAGE_INDEX
	) {
		throw new Error("Invalid session image reference.");
	}
	const items = readBoundedTranscriptItems(directory);
	if (!items || itemIndex >= items.length) {
		throw new Error("This session image is unavailable.");
	}
	const image = readTranscriptInlineImages(items[itemIndex]!, MAX_STORED_IMAGE_BYTES)
		.find((entry) => entry.imageIndex === imageIndex);
	if (!image) throw new Error("This session image is unavailable.");
	const name = typeof requestedName === "string" && requestedName.trim() && requestedName.length <= 255
		? requestedName.trim() : `image-${imageIndex + 1}.${mimeExtension(image.mimeType)}`;
	return { mime: image.mimeType, dataUrl: `data:${image.mimeType};base64,${image.data}`, name };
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

interface TimelineUserImageMeta {
	entryIndex: number;
	readonly rawText: string;
	readonly text: string;
	readonly imagesCount: number;
	readonly imagesKnown: boolean;
	readonly contextOnly: boolean;
}

function attachAlignedUserImages(options: {
	readonly directory: string;
	readonly entries: Entry[];
	readonly askedUsers: readonly AskedUserImageMeta[];
	readonly allUsers: readonly TimelineUserImageMeta[];
	readonly items: readonly JsonObject[];
	readonly storedImages: readonly string[];
	readonly allowSequentialFallback: boolean;
}): void {
	const { directory, entries, askedUsers, allUsers, items, storedImages, allowSequentialFallback } = options;

	if (askedUsers.length > 0 && storedImages.length > 0) {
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

	if (allUsers.length === 0 || items.length === 0) return;
	const needsTranscriptFallback = allUsers.some((meta) => {
		if (meta.contextOnly) return false;
		if (meta.imagesKnown && meta.imagesCount === 0) return false;
		const existing = entries[meta.entryIndex];
		return existing?.kind === "user" && (!existing.images || existing.images.length === 0);
	});
	if (!needsTranscriptFallback) return;

	const itemIndexes = alignTranscriptUserItems(items, allUsers.map((entry) => ({ ...entry, images: entry.imagesCount })));
	for (let idx = 0; idx < allUsers.length; idx += 1) {
		const meta = allUsers[idx]!;
		if (meta.contextOnly) continue;
		const existing = entries[meta.entryIndex];
		if (!existing || existing.kind !== "user" || (existing.images && existing.images.length > 0)) continue;
		const itemIndex = itemIndexes[idx];
		if (itemIndex == null) continue;
		const refs = readTranscriptInlineImages(items[itemIndex]!, MAX_STORED_IMAGE_BYTES).map(({ mimeType, imageIndex }) => ({
			kind: "transcript" as const,
			itemIndex,
			imageIndex,
			name: `image-${imageIndex + 1}.${mimeExtension(mimeType)}`,
		}));
		if (refs.length === 0) continue;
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
	const journal = readBoundedSessionJournal(directory);
	const entries: Entry[] = [];
	const storedImages = listStoredImages(directory);
	let storedCursor = 0;
	const askedUsers: AskedUserImageMeta[] = [];
	const allUsers: TimelineUserImageMeta[] = [];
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
				const visibleTrimmed = withoutContextPrefix(rawText).trim();
				const entryIndex = entries.length;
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
					askedUsers.push({
						entryIndex,
						rawText,
						text: visibleTrimmed,
						ts,
						imagesCount,
						matcherImages,
						sequentialPictures,
					});
					anchors.push({
						n: anchors.length,
						entryIndex,
						replyEntryIndex: null,
						text: visibleTrimmed,
						imagesCount,
						ts,
					});
				} else if (event["queued"]) {
					openTurn = "user";
				}
				allUsers.push({
					entryIndex,
					rawText,
					text: visibleTrimmed,
					imagesCount,
					imagesKnown: matcherImages !== undefined,
					contextOnly: Boolean(event["context_only"]),
				});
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
				while (allUsers.length > 0 && allUsers[allUsers.length - 1]!.entryIndex >= cut) {
					allUsers.pop();
				}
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

	const rewindBeforeVisibleHistory = Boolean(journal?.clipped && sawRewind);
	if (rewindBeforeVisibleHistory || (!sawUser && !sawRewind && !journal?.clipped)) {
		const native = readNativeReplay(items, provider, storedImages);
		if (rewindBeforeVisibleHistory || entries.length === 0) {
			attachAlignedUserImages({
				directory,
				entries: native.replay.entries,
				askedUsers: native.askedUsers,
				allUsers: native.allUsers,
				items,
				storedImages,
				allowSequentialFallback: !rewindBeforeVisibleHistory,
			});
			return native.replay;
		}
		const first = native.replay.entries.find((entry) => entry.kind === "user");
		if (first) {
			entries.unshift(first);
			for (const meta of askedUsers) meta.entryIndex += 1;
			for (const meta of allUsers) meta.entryIndex += 1;
			const firstMeta = native.askedUsers[0];
			if (firstMeta) {
				askedUsers.unshift({ ...firstMeta, entryIndex: 0 });
			}
			const firstAllMeta = native.allUsers[0];
			if (firstAllMeta) {
				allUsers.unshift({ ...firstAllMeta, entryIndex: 0 });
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
		allUsers,
		items,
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
	const data = readRegularFileSlice(join(directory, ".state", "session.lock"), 4096, "head");
	const lock = data && !data.clipped ? parseObject(data.text) : null;
	const pid = lock?.["pid"];
	return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid) ? pid : null;
}

function readNativeReplay(
	items: readonly JsonObject[],
	provider: ProviderName,
	storedImages: readonly string[],
): { readonly replay: HistoryReplay; readonly askedUsers: AskedUserImageMeta[]; readonly allUsers: TimelineUserImageMeta[] } {
	const result: Entry[] = [];
	const askedUsers: AskedUserImageMeta[] = [];
	const allUsers: TimelineUserImageMeta[] = [];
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
			const matchRawText = typeof item["content"] === "string"
				? item["content"]
				: parts.filter((part) => typeof part["text"] === "string").map((part) => string(part["text"])).join(" ");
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
					allUsers.push({
						entryIndex: result.length,
						rawText: matchRawText,
						text: withoutContextPrefix(matchRawText).trim(),
						imagesCount: images,
						imagesKnown: true,
						contextOnly: false,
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
		allUsers,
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
	const loc = resolveSessionToolOutputPath(directory, source);
	if (!loc) return { text: "", truncated: false, found: false };
	const output = readRegularFileSlice(loc.path, TOOL_OUTPUT_PREVIEW_LIMIT, "head");
	if (!output) return { text: "", truncated: false, found: false };
	const header = `$ ${command}\n`;
	const text = (output.text.startsWith(header) ? output.text.slice(header.length) : output.text).trimEnd();
	return {
		text: output.clipped ? `${text}\n… Output shortened` : text,
		outputFile: loc.fileName,
		truncated: output.clipped,
		found: true,
	};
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
