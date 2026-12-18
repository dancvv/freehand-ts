import { createHash } from "node:crypto";
import { IMAGE_SNAPSHOT_PREFIX } from "../image-files.js";
import { parseDataUrl } from "./base.js";
import { geminiCallKey } from "./gemini-call.js";
import { isJsonObject, type JsonObject, type JsonValue, type ProviderName } from "../types.js";

const OTHER_URL_IMAGE = "[harness] an image that was not inline data was left out when the transcript changed format";
const ANTHROPIC_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export const FORMAT_NAMES: Readonly<Record<ProviderName, string>> = {
	"openai-responses": "OpenAI Responses",
	anthropic: "Anthropic Messages",
	gemini: "Google Gemini Contents",
	"openai-chat": "Chat Completions",
	copilot: "GitHub Copilot",
};

export function formatModelJson(
	value: JsonValue,
	options?: { readonly ensureAscii?: boolean; readonly sortKeys?: boolean },
): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => formatModelJson(item, options)).join(", ")}]`;
	}
	if (isJsonObject(value)) {
		const entries = Object.entries(value);
		if (options?.sortKeys) {
			entries.sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
		}
		const fields = entries.flatMap(([key, child]) =>
			child === undefined ? [] : [`${formatModelJson(key, options)}: ${formatModelJson(child, options)}`],
		);
		return `{${fields.join(", ")}}`;
	}
	const encoded = JSON.stringify(value);
	if (options?.ensureAscii === false) return encoded;
	return encoded.replace(/[\u007f-\uffff]/g, (char) =>
		`\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

function sanitizeAnthropicToolId(raw: string, map: Map<string, string>): string {
	const existing = map.get(raw);
	if (existing) return existing;
	const used = new Set(map.values());
	if (ANTHROPIC_ID_RE.test(raw) && !used.has(raw)) {
		map.set(raw, raw);
		return raw;
	}
	const stem = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48).replace(/^_+|_+$/g, "") || "call";
	const hash = createHash("sha256").update(raw).digest("hex").slice(0, 12);
	let cand = `${stem}_${hash}`.slice(0, 64);
	for (let suffix = 2; used.has(cand); suffix += 1) {
		const tail = `_${hash}_${suffix}`;
		cand = `${stem.slice(0, Math.max(1, 64 - tail.length))}${tail}`;
	}
	map.set(raw, cand);
	return cand;
}

function plainText(content: JsonValue | undefined): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const p of content) {
		if (
			isJsonObject(p) &&
			(p["type"] === undefined || p["type"] === "text" || p["type"] === "input_text" || p["type"] === "output_text") &&
			typeof p["text"] === "string"
		) {
			out += p["text"];
		}
	}
	return out;
}

function toResponsesParts(blocks: readonly JsonValue[]): JsonObject[] {
	const out: JsonObject[] = [];
	for (const b of blocks) {
		if (!isJsonObject(b)) continue;
		const typ = b["type"];
		if ((typ === "text" || typ === "input_text" || typ === "output_text") && typeof b["text"] === "string" && b["text"]) {
			out.push({ type: "input_text", text: b["text"] });
		} else if (typ === undefined && typeof b["text"] === "string" && b["text"] && !b["thought"]) {
			out.push({ type: "input_text", text: b["text"] });
		} else if (typ === "image" && isJsonObject(b["source"])) {
			const src = b["source"];
			if (src["type"] === "url" && typeof src["url"] === "string" && src["url"].startsWith(IMAGE_SNAPSHOT_PREFIX)) {
				out.push({ type: "input_image", image_url: src["url"] });
			} else if (src["type"] === "base64" && typeof src["media_type"] === "string" && typeof src["data"] === "string") {
				out.push({ type: "input_image", image_url: `data:${src["media_type"]};base64,${src["data"]}` });
			} else {
				out.push({ type: "input_text", text: OTHER_URL_IMAGE });
			}
		} else if (isJsonObject(b["fileData"]) && typeof b["fileData"]["fileUri"] === "string" && b["fileData"]["fileUri"].startsWith(IMAGE_SNAPSHOT_PREFIX)) {
			out.push({ type: "input_image", image_url: b["fileData"]["fileUri"] });
		} else if (isJsonObject(b["inlineData"])) {
			const inl = b["inlineData"];
			if (typeof inl["mimeType"] === "string" && typeof inl["data"] === "string") {
				out.push({ type: "input_image", image_url: `data:${inl["mimeType"]};base64,${inl["data"]}` });
			}
		} else if (typ === "image_url") {
			const rawUrl = b["image_url"];
			const url = isJsonObject(rawUrl) ? rawUrl["url"] : rawUrl;
			if (typeof url === "string" && url) {
				out.push({ type: "input_image", image_url: url });
			}
		} else if (typ === "input_image" && typeof b["image_url"] === "string" && b["image_url"]) {
			out.push({ type: "input_image", image_url: b["image_url"] });
		}
	}
	return out;
}

export function anthropicToResponses(items: readonly JsonObject[]): JsonObject[] {
	const out: JsonObject[] = [];
	for (const it of items) {
		const role = it["role"];
		const c = it["content"];
		if (role === "system") {
			out.push({ type: "message", role: "developer", content: [{ type: "input_text", text: plainText(c) }] });
			continue;
		}
		const blocks: JsonValue[] =
			typeof c === "string" ? [{ type: "text", text: c }] : Array.isArray(c) ? c : [];
		if (role === "assistant") {
			let texts: JsonObject[] = [];
			for (const b of blocks) {
				if (!isJsonObject(b)) continue;
				if (b["type"] === "text" && typeof b["text"] === "string" && b["text"]) {
					texts.push({ type: "output_text", text: b["text"] });
				} else if (b["type"] === "tool_use") {
					if (texts.length > 0) {
						out.push({ type: "message", role: "assistant", content: texts });
						texts = [];
					}
					out.push({
						type: "function_call",
						call_id: String(b["id"] ?? "call"),
						name: String(b["name"] ?? "bash"),
					arguments: formatModelJson(b["input"] ?? {}),
					});
				}
			}
			if (texts.length > 0) {
				out.push({ type: "message", role: "assistant", content: texts });
			}
		} else if (role === "user") {
			const parts: JsonObject[] = [];
			for (const b of blocks) {
				if (!isJsonObject(b)) continue;
				if (b["type"] === "tool_result") {
					const rc = b["content"];
					const sub = Array.isArray(rc) ? toResponsesParts(rc) : [];
					const txt = Array.isArray(rc) ? plainText(rc) : String(rc ?? "");
					out.push({
						type: "function_call_output",
						call_id: String(b["tool_use_id"] ?? "call"),
						output: txt,
					});
					const imgs = sub.filter((p) => p["type"] === "input_image");
					if (imgs.length > 0) {
						out.push({ type: "message", role: "user", content: imgs });
					}
				} else {
					parts.push(...toResponsesParts([b]));
				}
			}
			if (parts.length > 0) {
				out.push({ type: "message", role: "user", content: parts });
			}
		}
	}
	return out;
}

export function chatToResponses(items: readonly JsonObject[]): JsonObject[] {
	const out: JsonObject[] = [];
	for (const it of items) {
		const role = it["role"];
		const c = it["content"];
		if (role === "system" || role === "developer") {
			out.push({ type: "message", role: "developer", content: [{ type: "input_text", text: plainText(c) }] });
		} else if (role === "user") {
			const parts =
				typeof c === "string"
					? [{ type: "input_text", text: c }]
					: Array.isArray(c)
						? toResponsesParts(c)
						: [];
			if (parts.length > 0) {
				out.push({ type: "message", role: "user", content: parts });
			}
		} else if (role === "assistant") {
			const txt = plainText(c);
			if (txt) {
				out.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: txt }] });
			}
			if (Array.isArray(it["tool_calls"])) {
				for (const tc of it["tool_calls"]) {
					if (!isJsonObject(tc)) continue;
					const fn = isJsonObject(tc["function"]) ? tc["function"] : {};
					out.push({
						type: "function_call",
						call_id: String(tc["id"] ?? "call"),
						name: String(fn["name"] ?? "bash"),
						arguments: String(fn["arguments"] ?? "{}"),
					});
				}
			}
		} else if (role === "tool") {
			out.push({
				type: "function_call_output",
				call_id: String(it["tool_call_id"] ?? "call"),
				output: typeof c === "string" ? c : plainText(c),
			});
		}
	}
	return out;
}

export function geminiToResponses(items: readonly JsonObject[]): JsonObject[] {
	const out: JsonObject[] = [];
	for (const it of items) {
		const role = it["role"];
		const parts = Array.isArray(it["parts"]) ? it["parts"] : [];
		if (role === "model") {
			let texts: JsonObject[] = [];
			for (const p of parts) {
				if (!isJsonObject(p) || p["thought"] === true) continue;
				if (typeof p["text"] === "string" && p["text"]) {
					texts.push({ type: "output_text", text: p["text"] });
				} else if (isJsonObject(p["functionCall"])) {
					if (texts.length > 0) {
						out.push({ type: "message", role: "assistant", content: texts });
						texts = [];
					}
					const fc = p["functionCall"];
					const { id, name } = geminiCallKey(fc);
					out.push({
						type: "function_call",
						call_id: id,
						name,
						arguments: JSON.stringify(fc["args"] ?? {}),
					});
				}
			}
			if (texts.length > 0) {
				out.push({ type: "message", role: "assistant", content: texts });
			}
		} else {
			const userParts: JsonObject[] = [];
			for (const p of parts) {
				if (!isJsonObject(p)) continue;
				if (isJsonObject(p["functionResponse"])) {
					const fr = p["functionResponse"];
					const respObj = isJsonObject(fr["response"]) ? fr["response"] : {};
					out.push({
						type: "function_call_output",
						call_id: geminiCallKey(fr).id,
						output: typeof respObj["output"] === "string" ? respObj["output"] : JSON.stringify(respObj),
					});
				} else {
					userParts.push(...toResponsesParts([p]));
				}
			}
			if (userParts.length > 0) {
				out.push({ type: "message", role: "user", content: userParts });
			}
		}
	}
	return out;
}

export function responsesToAnthropic(items: readonly JsonObject[]): JsonObject[] {
	const out: JsonObject[] = [];
	const idMap = new Map<string, string>();
	const push = (role: "user" | "assistant", blocks: JsonObject[]) => {
		if (blocks.length === 0) return;
		const last = out.at(-1);
		if (role === "assistant" && last?.["role"] === "assistant" && Array.isArray(last["content"])) {
			out[out.length - 1] = { ...last, content: [...last["content"], ...blocks] };
		} else {
			out.push({ role, content: blocks });
		}
	};

	const toAnthropicParts = (content: JsonValue | undefined): JsonObject[] => {
		if (typeof content === "string") {
			return content ? [{ type: "text", text: content }] : [];
		}
		if (!Array.isArray(content)) return [];
		const blocks: JsonObject[] = [];
		for (const p of content) {
			if (!isJsonObject(p)) continue;
			const typ = p["type"];
			if ((typ === "input_text" || typ === "output_text" || typ === "text") && typeof p["text"] === "string" && p["text"]) {
				blocks.push({ type: "text", text: p["text"] });
			} else if (typ === "input_image" || typ === "image_url") {
				const rawUrl = p["image_url"];
				const url = isJsonObject(rawUrl) ? String(rawUrl["url"] ?? "") : String(rawUrl ?? "");
				if (url.startsWith(IMAGE_SNAPSHOT_PREFIX)) {
					blocks.push({ type: "image", source: { type: "url", url } });
					continue;
				}
				const parsed = parseDataUrl(url);
				blocks.push(
					parsed
						? { type: "image", source: { type: "base64", media_type: parsed.mediaType, data: parsed.data } }
						: { type: "text", text: OTHER_URL_IMAGE },
				);
			}
		}
		return blocks;
	};

	for (const it of items) {
		const typ = it["type"];
		const role = it["role"];
		if (typ === "reasoning") continue;
		if (typ === "function_call") {
			let inp: JsonObject = {};
			try {
				const parsed: unknown = JSON.parse(String(it["arguments"] ?? "{}"));
				if (isJsonObject(parsed)) inp = parsed;
			} catch {
				inp = {};
			}
			push("assistant", [
				{
					type: "tool_use",
					id: sanitizeAnthropicToolId(String(it["call_id"] ?? "call"), idMap),
					name: String(it["name"] ?? "bash"),
					input: inp,
				},
			]);
		} else if (typ === "function_call_output") {
			const rawOut = it["output"];
			push("user", [
				{
					type: "tool_result",
					tool_use_id: sanitizeAnthropicToolId(String(it["call_id"] ?? "call"), idMap),
					content: typeof rawOut === "string" ? rawOut : toAnthropicParts(rawOut),
				},
			]);
		} else if (role === "developer" || role === "system") {
			out.push({ role: "system", content: plainText(it["content"]) });
		} else if (role === "user" || role === "assistant") {
			push(role, toAnthropicParts(it["content"]));
		}
	}
	return out;
}

export function responsesToChat(items: readonly JsonObject[]): JsonObject[] {
	const out: JsonObject[] = [];
	for (const it of items) {
		const typ = it["type"];
		const role = it["role"];
		if (typ === "reasoning") continue;
		if (typ === "function_call") {
			const call: JsonObject = {
				id: String(it["call_id"] ?? "call"),
				type: "function",
				function: {
					name: String(it["name"] ?? "bash"),
					arguments: String(it["arguments"] ?? "{}"),
				},
			};
			const last = out.at(-1);
			if (last?.["role"] === "assistant") {
				const existingCalls = Array.isArray(last["tool_calls"]) ? last["tool_calls"] : [];
				out[out.length - 1] = { ...last, tool_calls: [...existingCalls, call] };
			} else {
				out.push({ role: "assistant", content: "", tool_calls: [call] });
			}
		} else if (typ === "function_call_output") {
			out.push({
				role: "tool",
				tool_call_id: String(it["call_id"] ?? "call"),
				content: typeof it["output"] === "string" ? it["output"] : plainText(it["output"]),
			});
		} else if (role === "developer" || role === "system") {
			out.push({ role: "user", content: plainText(it["content"]) });
		} else if (role === "user") {
			const c = it["content"];
			if (typeof c === "string") {
				out.push({ role: "user", content: c });
			} else {
				const rParts = Array.isArray(c) ? toResponsesParts(c) : [];
				const allText = rParts.every((p) => p["type"] === "input_text");
				if (allText) {
					out.push({ role: "user", content: rParts.map((p) => String(p["text"] ?? "")).join("") });
				} else {
					out.push({
						role: "user",
						content: rParts.map((p) =>
							p["type"] === "input_image"
								? { type: "image_url", image_url: { url: String(p["image_url"] ?? "") } }
								: { type: "text", text: String(p["text"] ?? "") },
						),
					});
				}
			}
		} else if (role === "assistant") {
			const txt = plainText(it["content"]);
			if (txt) {
				const last = out.at(-1);
				if (last?.["role"] === "assistant" && !last["tool_calls"]) {
					out[out.length - 1] = { ...last, content: `${String(last["content"] ?? "")}${txt}` };
				} else {
					out.push({ role: "assistant", content: txt });
				}
			}
		}
	}
	return out;
}

export function responsesToGemini(items: readonly JsonObject[]): JsonObject[] {
	const out: JsonObject[] = [];
	const callNames = new Map<string, string>();
	const push = (role: "user" | "model", parts: JsonObject[]) => {
		if (parts.length === 0) return;
		const last = out.at(-1);
		if (last?.["role"] === role && Array.isArray(last["parts"])) {
			out[out.length - 1] = { ...last, parts: [...last["parts"], ...parts] };
		} else {
			out.push({ role, parts });
		}
	};

	for (const it of items) {
		const typ = it["type"];
		const role = it["role"];
		if (typ === "reasoning") continue;
		if (typ === "function_call") {
			let args: JsonObject = {};
			try {
				const parsed: unknown = JSON.parse(String(it["arguments"] ?? "{}"));
				if (isJsonObject(parsed)) args = parsed;
			} catch {
				args = {};
			}
			const name = String(it["name"] ?? "bash");
			const id = String(it["call_id"] ?? name);
			callNames.set(id, name);
			push("model", [{ functionCall: { id, name, args } }]);
		} else if (typ === "function_call_output") {
			const id = String(it["call_id"] ?? "bash");
			const name = callNames.get(id) ?? (id.includes(":") ? (id.split(":", 1)[0] ?? "bash") : "bash");
			push("user", [
				{
					functionResponse: {
						id,
						name,
						response: { output: typeof it["output"] === "string" ? it["output"] : plainText(it["output"]) },
					},
				},
			]);
		} else if (role === "developer" || role === "system") {
			const txt = plainText(it["content"]);
			if (txt) push("user", [{ text: txt }]);
		} else if (role === "assistant") {
			const txt = plainText(it["content"]);
			if (txt) push("model", [{ text: txt }]);
		} else if (role === "user") {
			const c = it["content"];
			const rParts = typeof c === "string" ? [{ type: "input_text", text: c }] : Array.isArray(c) ? toResponsesParts(c) : [];
			const gParts: JsonObject[] = [];
			for (const p of rParts) {
				if (p["type"] === "input_image" && typeof p["image_url"] === "string") {
					if (p["image_url"].startsWith(IMAGE_SNAPSHOT_PREFIX)) {
						gParts.push({ fileData: { fileUri: p["image_url"] } });
						continue;
					}
					const parsed = parseDataUrl(p["image_url"]);
					gParts.push(
						parsed
							? { inlineData: { mimeType: parsed.mediaType, data: parsed.data } }
							: { text: OTHER_URL_IMAGE },
					);
				} else if (typeof p["text"] === "string" && p["text"]) {
					gParts.push({ text: p["text"] });
				}
			}
			push("user", gParts);
		}
	}
	return out;
}

export function convertTranscript(
	items: readonly JsonObject[],
	from: ProviderName,
	to: ProviderName,
): JsonObject[] {
	if (from === to || (from === "copilot" && to === "openai-chat") || (from === "openai-chat" && to === "copilot")) {
		return [...items];
	}
	let canonical: JsonObject[];
	switch (from) {
		case "openai-responses":
			canonical = [...items];
			break;
		case "anthropic":
			canonical = anthropicToResponses(items);
			break;
		case "copilot":
		case "openai-chat":
			canonical = chatToResponses(items);
			break;
		case "gemini":
			canonical = geminiToResponses(items);
			break;
		default: {
			const _exhaustive: never = from;
			return _exhaustive;
		}
	}
	switch (to) {
		case "openai-responses":
			return canonical;
		case "anthropic":
			return responsesToAnthropic(canonical);
		case "copilot":
		case "openai-chat":
			return responsesToChat(canonical);
		case "gemini":
			return responsesToGemini(canonical);
		default: {
			const _exhaustive: never = to;
			return _exhaustive;
		}
	}
}
