import type { Entry, ToolState } from "./protocol.js";

type Tool = Extract<Entry, { kind: "tool" }>;
type Problem = "Failed" | "Timed out" | "Stopped" | "No result recorded";

const shortOutput = 400;

export interface ToolTraceOptions {
	readonly onOpenFullLog?: (outputFile: string, trigger: HTMLButtonElement) => void;
}

export class ToolTrace {
	private session: string | undefined;
	private index = 0;
	private readonly choices = new Map<string, Map<string, boolean>>();
	private readonly onOpenFullLog: ((outputFile: string, trigger: HTMLButtonElement) => void) | undefined;

	public constructor(options: ToolTraceOptions = {}) {
		this.onOpenFullLog = options.onOpenFullLog;
	}

	public reset(session: string | undefined): void {
		this.session = session;
		this.index = 0;
	}

	public row(entry: Tool, previous?: HTMLDetailsElement | null): HTMLDetailsElement {
		const key = previous?.dataset.trace ?? `tool-${this.index++}`;
		const resolved = resolveToolStatus(entry);
		const summary = document.createElement("summary");
		const description = entry.description?.trim() ?? "";
		const commandText = entry.command || "Command unavailable";
		const summaryTitle = description || commandText;
		const command = part("span", summaryTitle, description ? "tool-command tool-description" : "tool-command");
		command.title = description ? `${description}\n$ ${commandText}` : commandText;
		const state = part("span", resolved.text, "tool-state");
		state.dataset.state = resolved.state === "running"
			? "running"
			: resolved.state === "stopped"
				? "stopped"
				: resolved.problem
					? "problem"
					: "done";
		summary.append(part("span", "Bash", "tool-label"), command);
		if (entry.truncated) {
			const badge = part("span", "Truncated", "tool-truncated-badge");
			badge.dataset.findIgnore = "true";
			summary.append(badge);
		}
		summary.append(state);

		const input = part("pre", commandText, "tool-input");
		const output = part("pre", entry.output || (resolved.state === "running" ? "Waiting for output…" : "No output."), "tool-output");
		for (const [block, label] of [[input, "Bash command"], [output, "Bash output"]] as const) {
			block.tabIndex = 0;
			block.setAttribute("aria-label", label);
		}
		const body = document.createElement("div");
		body.className = "tool-body";
		body.append(input, output);
		if (entry.truncated) {
			const meta = document.createElement("div");
			meta.className = "tool-output-meta";
			meta.dataset.findIgnore = "true";
			meta.append(part("span", "Output truncated", "tool-truncated-note"));
			if (entry.outputFile && this.onOpenFullLog) {
				const openFullLog = part("button", "Open full log", "outline tool-full-log");
				openFullLog.type = "button";
				openFullLog.dataset.outputFile = entry.outputFile;
				openFullLog.setAttribute("aria-label", `Open full log for ${summaryTitle}`);
				const file = entry.outputFile;
				const handler = this.onOpenFullLog;
				openFullLog.addEventListener("click", () => handler(file, openFullLog));
				meta.append(openFullLog);
			}
			body.append(meta);
		}

		const details = this.disclosure(key, "tool", summary);
		details.dataset.size = String(entry.output.length + entry.command.length);
		details.dataset.toolState = resolved.state;
		if (description) details.dataset.description = description;
		if (entry.outputFile) details.dataset.outputFile = entry.outputFile;
		if (entry.truncated) details.dataset.truncated = "true";
		if (resolved.problem) details.dataset.problem = resolved.problem;
		if (resolved.state === "running") details.dataset.running = "";
		details.append(body);
		details.open = this.chosen(key) ?? (
			resolved.expandByDefault || (resolved.state !== "running" && Number(details.dataset.size) <= shortOutput)
		);
		return details;
	}

	public ungroup(timeline: HTMLElement): void {
		for (const group of timeline.querySelectorAll(":scope > .tool-group")) {
			const body = group.querySelector(".tool-group-body");
			if (body) group.replaceWith(...body.children);
		}
	}

	public group(entries: readonly HTMLElement[]): void {
		let members: HTMLElement[] = [];
		let tools: HTMLDetailsElement[] = [];
		const flush = () => {
			const long = tools.reduce((size, tool) => size + Number(tool.dataset.size), 0) > shortOutput;
			const first = tools[0];
			if (first && (tools.length >= 3 || (tools.length > 1 && long))) this.bundle(first, tools, members);
			members = [];
			tools = [];
		};
		for (const entry of entries) {
			if (entry instanceof HTMLDetailsElement && entry.classList.contains("tool") && !("running" in entry.dataset)) {
				members.push(entry);
				tools.push(entry);
			} else {
				flush();
			}
		}
		flush();
	}

	private bundle(first: HTMLDetailsElement, tools: readonly HTMLDetailsElement[], members: readonly HTMLElement[]): void {
		const key = `group-${first.dataset.trace}`;
		const summary = document.createElement("summary");
		summary.append(part("span", `${tools.length} Bash commands`, "group-label"));
		const counts = new Map<Problem, number>();
		for (const tool of tools) {
			const problem = tool.dataset.problem as Problem | undefined;
			if (problem) counts.set(problem, (counts.get(problem) ?? 0) + 1);
			const toolState = tool.dataset.toolState;
			tool.open = this.chosen(tool.dataset.trace ?? "") ?? (toolState === "failed" || toolState === "timed_out");
		}
		if (counts.size) {
			const order: readonly Problem[] = ["Failed", "Timed out", "Stopped", "No result recorded"];
			const status = order
				.filter((kind) => counts.has(kind))
				.map((kind) => `${counts.get(kind)} ${kind.toLowerCase()}`)
				.join(" · ");
			const state = part("span", status, "group-state");
			if (counts.size === 1 && counts.has("Stopped")) state.dataset.state = "stopped";
			summary.append(state);
		}
		const details = this.disclosure(key, "tool-group", summary);
		details.dataset.allOk = String(tools.every((tool) => tool.dataset.toolState === "ok"));
		const body = document.createElement("div");
		body.className = "tool-group-body";
		first.before(details);
		body.append(...members);
		details.append(body);
		details.open = this.chosen(key) ?? tools.some((tool) => this.chosen(tool.dataset.trace ?? "") === true);
	}

	private chosen(key: string): boolean | undefined {
		return this.session ? this.choices.get(this.session)?.get(key) : undefined;
	}

	private disclosure(key: string, className: string, summary: HTMLElement): HTMLDetailsElement {
		const details = document.createElement("details");
		details.className = className;
		details.dataset.trace = key;
		details.append(summary);
		const session = this.session;
		if (session) summary.addEventListener("click", () => {
			let choices = this.choices.get(session);
			if (!choices) this.choices.set(session, choices = new Map());
			choices.set(key, !details.open);
		});
		return details;
	}
}

function resolveToolStatus({ status, output, state }: Tool): {
	readonly state: ToolState;
	readonly text: string;
	readonly problem?: Problem;
	readonly expandByDefault: boolean;
} {
	if (state === "running" || (!state && status === "Running")) {
		return { state: "running", text: "Running", expandByDefault: false };
	}
	if (state === "timed_out" || status === "Timed out" || /\[killed after \d+s timeout\]\s*$/.test(output)) {
		return { state: "timed_out", text: "Timed out", problem: "Timed out", expandByDefault: true };
	}
	if (state === "stopped" || status === "Stopped") {
		return { state: "stopped", text: "Stopped", problem: "Stopped", expandByDefault: false };
	}
	if (state === "no_result" || status === "No result recorded") {
		return { state: "no_result", text: "No result recorded", problem: "No result recorded", expandByDefault: false };
	}
	const exit = /^Exit (-?\d+)/.exec(status)?.[1] ??
		/\[exit (-?\d+), [\d.]+s\]\s*$/.exec(output)?.[1];
	if (exit !== undefined && exit !== "0") {
		return { state: "failed", text: `Exit ${exit}`, problem: "Failed", expandByDefault: true };
	}
	if (
		state === "failed" ||
		status === "Failed" ||
		/^bash: (?:the tool call failed|arguments are not valid JSON|timeout_s must be|blocked by hook|command failed)/.test(output)
	) {
		return { state: "failed", text: "Failed", problem: "Failed", expandByDefault: true };
	}
	return { state: "ok", text: status || "Finished", expandByDefault: false };
}

function part<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = className;
	node.textContent = text;
	return node;
}
