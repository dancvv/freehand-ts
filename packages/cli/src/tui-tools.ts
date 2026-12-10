import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isJsonObject, readOutputWithMiddleCap, type JsonObject } from "@freehandts/core";
import { terminalText } from "./terminal.js";
import { safeInlineText } from "./workbench.js";

const COLLAPSED_TAIL_LINES = 8;
const EXPANDED_MAX_CHARS = 200_000;

export interface ActiveToolExecution {
	readonly tool: string;
	readonly command: string;
	readonly description: string | null;
	readonly timeoutS: number | null;
	readonly outputPath: string | null;
}

export interface ToolExecutionRecord {
	readonly index: number;
	readonly callId: string;
	readonly tool: string;
	readonly command: string;
	readonly description: string | null;
	readonly timeoutS: number | null;
	readonly status: "running" | "done" | "error";
	readonly exitCode: number | null;
	readonly killed: boolean;
	readonly durationS: number | null;
	readonly outputPath: string | null;
	readonly outputText: string;
}

interface MutableToolRecord {
	index: number;
	callId: string;
	tool: string;
	command: string;
	description: string | null;
	timeoutS: number | null;
	status: "running" | "done" | "error";
	exitCode: number | null;
	killed: boolean;
	durationS: number | null;
	outputPath: string | null;
	outputText: string;
}

function parseToolArgs(rawArgs: unknown): JsonObject {
	if (isJsonObject(rawArgs)) return rawArgs;
	if (typeof rawArgs === "string") {
		try {
			const parsed: unknown = JSON.parse(rawArgs);
			if (isJsonObject(parsed)) return parsed;
		} catch {
			return {};
		}
	}
	return {};
}

export function extractToolCommand(args: JsonObject): string {
	return typeof args["command"] === "string" ? args["command"] : JSON.stringify(args);
}

export function extractToolDescription(args: JsonObject): string | null {
	const value = args["description"];
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

export function extractToolTimeout(args: JsonObject): number | null {
	const value = args["timeout_s"];
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readCappedToolOutput(outputPath: string, command: string): string {
	if (!existsSync(outputPath)) return "";
	let text = readOutputWithMiddleCap(outputPath, command);
	if (text.length > EXPANDED_MAX_CHARS) {
		const half = Math.floor(EXPANDED_MAX_CHARS / 2);
		text =
			`${text.slice(0, half)}\n` +
			`… [${text.length - EXPANDED_MAX_CHARS} chars omitted in terminal view; full log: ${outputPath}] …\n` +
			text.slice(-half);
	}
	return text;
}

export function readSessionToolExecutions(
	sessionDir: string,
	active?: ActiveToolExecution | null,
): ToolExecutionRecord[] {
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	const records: MutableToolRecord[] = [];
	const byCallId = new Map<string, MutableToolRecord>();

	if (existsSync(journalPath)) {
		const rawLines = readFileSync(journalPath, "utf8").split(/\r?\n/);
		for (const raw of rawLines) {
			if (!raw.trim()) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(raw);
			} catch {
				continue;
			}
			if (!isJsonObject(parsed)) continue;
			const kind = parsed["kind"];
			if (kind === "tool_call") {
				const args = parseToolArgs(parsed["args"]);
				const callId = typeof parsed["call_id"] === "string" ? parsed["call_id"] : `call-${records.length + 1}`;
				const tool = typeof parsed["tool"] === "string" ? parsed["tool"] : "bash";
				const rec: MutableToolRecord = {
					index: records.length + 1,
					callId,
					tool,
					command: extractToolCommand(args),
					description: extractToolDescription(args),
					timeoutS: extractToolTimeout(args),
					status: "running",
					exitCode: null,
					killed: false,
					durationS: null,
					outputPath: null,
					outputText: "",
				};
				records.push(rec);
				byCallId.set(callId, rec);
			} else if (kind === "tool_result") {
				const callId = typeof parsed["call_id"] === "string" ? parsed["call_id"] : "";
				const rec = (callId ? byCallId.get(callId) : undefined) ?? records.findLast((r) => r.status === "running");
				if (!rec) continue;
				rec.status = "done";
				rec.exitCode = typeof parsed["exit_code"] === "number" ? parsed["exit_code"] : null;
				rec.killed = parsed["killed"] === true;
				rec.durationS = typeof parsed["duration_s"] === "number" ? parsed["duration_s"] : null;
				rec.outputPath = typeof parsed["output"] === "string" ? parsed["output"] : null;
				if (rec.outputPath) {
					rec.outputText = readCappedToolOutput(rec.outputPath, rec.command);
				}
			} else if (kind === "tool_error") {
				const callId = typeof parsed["call_id"] === "string" ? parsed["call_id"] : "";
				const rec = (callId ? byCallId.get(callId) : undefined) ?? records.findLast((r) => r.status === "running");
				if (!rec) continue;
				rec.status = "error";
				rec.outputText = typeof parsed["error"] === "string" ? parsed["error"] : "tool call failed";
			}
		}
	}

	if (active) {
		const last = records.at(-1);
		if (last && last.status === "running" && last.tool === active.tool && last.command === active.command) {
			if (active.outputPath) {
				last.outputPath = active.outputPath;
				last.outputText = readCappedToolOutput(active.outputPath, active.command);
			}
		} else {
			records.push({
				index: records.length + 1,
				callId: `live-${records.length + 1}`,
				tool: active.tool,
				command: active.command,
				description: active.description,
				timeoutS: active.timeoutS,
				status: "running",
				exitCode: null,
				killed: false,
				durationS: null,
				outputPath: active.outputPath,
				outputText: active.outputPath ? readCappedToolOutput(active.outputPath, active.command) : "",
			});
		}
	}

	return records;
}

export function formatToolStatus(
	record: Pick<ToolExecutionRecord, "status" | "exitCode" | "killed" | "durationS">,
): string {
	if (record.status === "running") return "[running]";
	if (record.status === "error") return "[error]";
	const duration = record.durationS !== null ? `, ${record.durationS}s` : "";
	if (record.killed) return `[killed (timeout)${duration}]`;
	if (record.exitCode !== null) return `[exit ${record.exitCode}${duration}]`;
	return "[done]";
}

export function formatToolStartLines(
	tool: string,
	args: JsonObject,
	defaultTimeoutS: number,
	expanded: boolean,
): string {
	const command = extractToolCommand(args);
	const description = extractToolDescription(args);
	const timeout = extractToolTimeout(args) ?? defaultTimeoutS;
	const timeoutSuffix = tool === "bash" && timeout ? ` (timeout ${String(timeout)}s)` : "";
	const cmdLines = terminalText(command).split("\n");
	const firstLine = cmdLines[0] ?? "";
	if (!expanded) {
		return `  $ ${firstLine}${timeoutSuffix}`;
	}
	const out: string[] = [];
	if (description) out.push(`  · ${safeInlineText(description)}`);
	out.push(`  $ ${firstLine}${timeoutSuffix}`);
	for (let i = 1; i < cmdLines.length; i += 1) {
		out.push(`    ${cmdLines[i]!}`);
	}
	return out.join("\n");
}

export function formatToolEndLines(
	tool: string,
	command: string,
	result: string,
	outputPath: string | null,
	expanded: boolean,
): string {
	if (!expanded) {
		const lines = terminalText(result).split("\n");
		const out: string[] = [];
		if (lines.length > COLLAPSED_TAIL_LINES) {
			out.push(
				`    … ${lines.length - COLLAPSED_TAIL_LINES} earlier lines · Ctrl+O for full output (/history for log)`,
			);
		}
		out.push(...lines.slice(-COLLAPSED_TAIL_LINES).map((line) => `    ${line}`));
		return out.join("\n");
	}

	let bodyText = result;
	if (tool === "bash" && outputPath && existsSync(outputPath)) {
		const rawFull = readCappedToolOutput(outputPath, command).replace(/\n+$/, "");
		const resultLines = result.split(/\r?\n/);
		const statusLine = resultLines.at(-1) ?? "";
		const hasTailStatus = /^\[(?:exit |killed )/.test(statusLine);
		if (rawFull.length > 0 && hasTailStatus) {
			bodyText = `${rawFull}\n${statusLine}`;
		} else if (rawFull.length > 0) {
			bodyText = rawFull;
		}
	}
	return terminalText(bodyText)
		.split("\n")
		.map((line) => `    ${line}`)
		.join("\n");
}

export function formatExpandedToolsDump(
	sessionId: string,
	records: readonly ToolExecutionRecord[],
): string {
	const out: string[] = [
		`Tool output: expanded (full) · session ${safeInlineText(sessionId)} · Ctrl+O to collapse`,
	];
	if (records.length === 0) {
		out.push("  (no tool calls in this session yet)");
		return out.join("\n");
	}
	for (const rec of records) {
		const status = formatToolStatus(rec);
		const desc = rec.description ? ` · ${safeInlineText(rec.description)}` : "";
		const timeout = rec.tool === "bash" && rec.timeoutS !== null ? ` (timeout ${rec.timeoutS}s)` : "";
		out.push(`  #${rec.index} ${safeInlineText(rec.tool)} · ${status}${desc}`);
		const cmdLines = terminalText(rec.command).split("\n");
		out.push(`  $ ${cmdLines[0] ?? ""}${timeout}`);
		for (let i = 1; i < cmdLines.length; i += 1) {
			out.push(`    ${cmdLines[i]!}`);
		}
		const cleanOutput = terminalText(rec.outputText).replace(/\n+$/, "");
		if (cleanOutput.length > 0) {
			for (const line of cleanOutput.split("\n")) {
				out.push(`    ${line}`);
			}
		} else if (rec.status === "running") {
			out.push("    (running — no output yet)");
		} else {
			out.push("    (no output)");
		}
		out.push(`    ${status}`);
	}
	return out.join("\n");
}

export function formatCollapsedToolsSummary(
	sessionId: string,
	records: readonly ToolExecutionRecord[],
): string {
	const out: string[] = [
		`Tool output: collapsed (compact) · session ${safeInlineText(sessionId)} · Ctrl+O to expand`,
	];
	for (const rec of records) {
		const firstLine = safeInlineText(rec.command.split(/\r?\n/, 1)[0] ?? rec.command);
		const status = formatToolStatus(rec);
		const cleanOutput = terminalText(rec.outputText).replace(/\n+$/, "");
		const lineCount = cleanOutput.length === 0 ? 0 : cleanOutput.split("\n").length;
		out.push(
			`  #${rec.index} $ ${firstLine} · ${status} · ${lineCount} line${lineCount === 1 ? "" : "s"} (collapsed)`,
		);
	}
	return out.join("\n");
}
