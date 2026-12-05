// Headless event schema and status output ported from Microsoft FreeHand (ui.py).
// Copyright (c) Microsoft Corporation. SPDX-License-Identifier: MIT

import type { Writable } from "node:stream";
import type { Agent, JsonObject, ObserverEvent } from "@freehandts/core";
import { terminalText } from "./terminal.js";

const PLAIN_TOOL_TAIL_LINES = 8;
const wholePercent = new Intl.NumberFormat("en-US", {
	maximumFractionDigits: 0, roundingMode: "halfEven", useGrouping: false,
});

function kfmt(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
	return String(n);
}

function inlineSafe(text: string): string {
	return terminalText(text).replace(/\n/g, " ");
}

export function formatHeadlessJsonEvent(ev: ObserverEvent): JsonObject | null {
	switch (ev.kind) {
		case "stream":
			if (ev.event.kind === "response.output_text.delta") {
				return { type: "text", delta: ev.event.delta };
			}
			if (ev.event.kind === "response.reasoning_summary_text.delta") {
				return { type: "reasoning", delta: ev.event.delta };
			}
			return null;
		case "model_call":
			return { type: "model_call", turn: ev.turn };
		case "tool_start":
			return { type: "tool_start", name: ev.name, args: ev.args, ...(ev.callId ? { call_id: ev.callId } : {}) };
		case "tool_end":
			return { type: "tool_end", name: ev.name, result: ev.result, ...(ev.callId ? { call_id: ev.callId } : {}) };
		case "transcript_edit":
			return {
				type: "context_edit",
				when: ev.when,
				before: ev.before,
				after: ev.after,
				bytes_before: ev.bytesBefore,
				bytes_after: ev.bytesAfter,
				tokens_before: ev.tokensBefore,
				tokens_after_est: ev.tokensAfterEst,
				images_before: ev.imagesBefore,
				images_after: ev.imagesAfter,
				viewed: ev.viewed
					? ev.viewed.map((v) => ({
							kb: v.kb,
							...(v.w !== undefined ? { w: v.w } : {}),
							...(v.h !== undefined ? { h: v.h } : {}),
						}))
					: null,
			};
		case "retry":
			if (ev.layer === "empty") {
				return {
					type: "retry",
					reason: ev.reason,
					status: ev.status,
					wait_s: ev.waitS,
					attempt: ev.attempt,
					max_retries: ev.maxRetries,
					layer: "empty",
				};
			}
			return {
				type: "retry",
				reason: ev.reason,
				status: ev.status,
				wait_s: ev.waitS,
				attempt: ev.attempt,
				detail: ev.detail,
				layer: ev.layer,
				max_retries: ev.maxRetries,
				retry_at: Date.now() / 1_000 + ev.waitS,
				waiting_for_network: ev.layer === "connection",
			};
		case "transport_fallback":
			return { type: "transport_fallback", message: ev.message, detail: ev.detail };
		case "compaction_start":
			return { type: "compaction_start", tokens_before: ev.tokensBefore, reason: ev.reason };
		case "compaction":
			return {
				type: "compaction",
				tokens_before: ev.tokensBefore,
				estimated_tokens_after: ev.estimatedTokensAfter,
				old_items: ev.oldItems,
				new_items: ev.newItems,
				archive: ev.archive,
				reason: ev.reason,
			};
		case "compaction_failed":
			return { type: "compaction_failed", error: ev.error };
		case "log":
		case "assistant_part":
		case "delivered":
			return null;
	}
}

export function formatHeadlessStatusLine(agent: Agent, status: string, sessionDir: string): string {
	const m = agent.meta;
	const cfg = agent.cfg;
	const cached = m.input_tokens > 0 ? ` (${wholePercent.format(100 * m.cached_tokens / m.input_tokens)}% cached)` : "";
	let cost = "";
	if (m.cost_known && m.input_tokens) {
		const price = `$${m.cost_usd.toFixed(2)}`;
		cost = ` · ${m.auth === "chatgpt" ? `≈${price} at API prices` : price}`;
	}
	const window = cfg.context_window;
	const used = window
		? `${kfmt(m.last_context_tokens)}/${kfmt(window)} (${wholePercent.format(100 * m.last_context_tokens / window)}%)`
		: kfmt(m.last_context_tokens);
	return (
		`${inlineSafe(cfg.model)} · ${cfg.reasoning_effort} · context ${used} · ` +
		`session in ${kfmt(m.input_tokens)}${cached} out ${kfmt(m.output_tokens)}${cost} · ` +
		`${inlineSafe(status)} · session ${inlineSafe(sessionDir)}`
	);
}

export interface PlainHeadlessRenderer {
	readonly observe: (ev: ObserverEvent) => void;
	readonly finish: (agent: Agent, status: string, sessionDir: string) => void;
	readonly interrupt: () => void;
}

export function createPlainHeadlessRenderer(stderr: Writable): PlainHeadlessRenderer {
	let openStream: "text" | "reasoning" | null = null;
	let atLineStart = true;

	const writeRaw = (text: string): void => {
		if (!text) return;
		stderr.write(text);
		atLineStart = text.endsWith("\n");
	};

	const closeLine = (): void => {
		if (!atLineStart) writeRaw("\n");
		openStream = null;
	};

	const writeLine = (line: string): void => {
		closeLine();
		writeRaw(`${terminalText(line)}\n`);
	};

	return {
		observe(ev: ObserverEvent): void {
			switch (ev.kind) {
				case "stream":
					if (ev.event.kind === "response.output_text.delta") {
						if (openStream === "reasoning") closeLine();
						openStream = "text";
						writeRaw(terminalText(ev.event.delta));
					} else if (ev.event.kind === "response.reasoning_summary_text.delta") {
						if (openStream === "text") closeLine();
						openStream = "reasoning";
						writeRaw(terminalText(ev.event.delta));
					}
					break;
				case "tool_start": {
					const rawCmd = typeof ev.args["command"] === "string" ? ev.args["command"] : JSON.stringify(ev.args);
					const oneLine = inlineSafe(rawCmd.split(/\r?\n/, 1)[0] ?? rawCmd);
					const desc = typeof ev.args["description"] === "string" ? inlineSafe(ev.args["description"]).trim() : "";
					writeLine(desc ? `$ ${oneLine}  # ${desc}` : `$ ${oneLine}`);
					break;
				}
				case "tool_end": {
					const lines = terminalText(ev.result).split("\n");
					closeLine();
					if (lines.length > PLAIN_TOOL_TAIL_LINES) {
						writeRaw(`  … ${lines.length - PLAIN_TOOL_TAIL_LINES} earlier lines\n`);
					}
					for (const line of lines.slice(-PLAIN_TOOL_TAIL_LINES)) {
						writeRaw(`  ${line}\n`);
					}
					break;
				}
				case "transcript_edit":
					writeLine(`◆ Context edited (${ev.before} → ${ev.after} items)`);
					break;
				case "retry":
					writeLine(`↻ Retrying (${inlineSafe(ev.reason)}, attempt ${ev.attempt}, wait ${ev.waitS.toFixed(1)}s)`);
					break;
				case "transport_fallback":
					writeLine(`↻ ${inlineSafe(ev.message)}`);
					break;
				case "compaction_start":
					writeLine(`◆ Compacting context (${ev.reason})…`);
					break;
				case "compaction":
					writeLine(`◆ Context compacted (${ev.oldItems} → ${ev.newItems} items)`);
					break;
				case "compaction_failed":
					writeLine(`◆ Compaction failed: ${inlineSafe(ev.error)}`);
					break;
				case "log":
				case "model_call":
				case "assistant_part":
				case "delivered":
					break;
			}
		},
		finish(agent: Agent, status: string, sessionDir: string): void {
			closeLine();
			writeRaw(`${formatHeadlessStatusLine(agent, status, sessionDir)}\n`);
		},
		interrupt(): void {
			closeLine();
		},
	};
}
