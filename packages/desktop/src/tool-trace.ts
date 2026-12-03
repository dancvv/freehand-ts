import type { Entry } from "./protocol.js";

type Tool = Extract<Entry, { kind: "tool" }>;
type Problem = "Failed" | "Timed out" | "Stopped" | "No result recorded";

const shortOutput = 400;

export class ToolTrace {
	private session: string | undefined;
	private index = 0;
	private readonly choices = new Map<string, Map<string, boolean>>();

	public reset(session: string | undefined): void {
		this.session = session;
		this.index = 0;
	}

	public row(entry: Tool, previous?: HTMLDetailsElement | null): HTMLDetailsElement {
		const key = previous?.dataset.trace ?? `tool-${this.index++}`;
		const status = statusOf(entry);
		const summary = document.createElement("summary");
		const command = part("span", entry.command || "Command unavailable", "tool-command");
		command.title = entry.command;
		const state = part("span", status.text, "tool-state");
		state.dataset.state = status.problem ? "problem" : entry.status === "Running" ? "running" : "done";
		summary.append(part("span", "Bash", "tool-label"), command, state);

		const input = part("pre", entry.command || "Command unavailable", "tool-input");
		const output = part("pre", entry.output || (entry.status === "Running" ? "Waiting for output…" : "No output."), "tool-output");
		for (const [block, label] of [[input, "Bash command"], [output, "Bash output"]] as const) {
			block.tabIndex = 0;
			block.setAttribute("aria-label", label);
		}
		const body = document.createElement("div");
		body.className = "tool-body";
		body.append(input, output);

		const details = this.disclosure(key, "tool", summary);
		details.dataset.size = String(entry.output.length + entry.command.length);
		if (status.problem) details.dataset.problem = status.problem;
		if (entry.status === "Running") details.dataset.running = "";
		details.append(body);
		details.open = this.chosen(key) ?? (entry.status !== "Running" && Number(details.dataset.size) <= shortOutput);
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
		let reasoning: HTMLElement[] = [];
		const flush = () => {
			const long = tools.reduce((size, tool) => size + Number(tool.dataset.size), 0) > shortOutput;
			const first = tools[0];
			if (first && (tools.length >= 3 || (tools.length > 1 && long))) this.bundle(first, tools, members);
			members = [];
			tools = [];
			reasoning = [];
		};
		for (const entry of entries) {
			if (entry instanceof HTMLDetailsElement && entry.classList.contains("tool") && !("running" in entry.dataset)) {
				members.push(...reasoning, entry);
				tools.push(entry);
				reasoning = [];
			} else if (tools.length && entry.classList.contains("reasoning")) {
				reasoning.push(entry);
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
		const counts = new Map<string, number>();
		for (const tool of tools) {
			const problem = tool.dataset.problem;
			if (problem) counts.set(problem, (counts.get(problem) ?? 0) + 1);
			tool.open = this.chosen(tool.dataset.trace ?? "") ?? Boolean(problem);
		}
		if (counts.size) {
			const status = [...counts].map(([problem, count]) => `${count} ${problem.toLowerCase()}`).join(" · ");
			summary.append(part("span", status, "group-state"));
		}
		const details = this.disclosure(key, "tool-group", summary);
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

function statusOf({ status, output }: Tool): { text: string; problem?: Problem } {
	if (status === "Failed" || status === "Timed out" || status === "Stopped" || status === "No result recorded") {
		return { text: status, problem: status };
	}
	const exit = /^Exit (-?\d+)/.exec(status)?.[1] ??
		/\[exit (-?\d+), [\d.]+s\]\s*$/.exec(output)?.[1];
	if (exit !== undefined && exit !== "0") return { text: `Exit ${exit}`, problem: "Failed" };
	if (/\[killed after \d+s timeout\]\s*$/.test(output)) return { text: "Timed out", problem: "Timed out" };
	if (/^bash: (?:the tool call failed|arguments are not valid JSON|timeout_s must be|blocked by hook)/.test(output)) {
		return { text: "Failed", problem: "Failed" };
	}
	return { text: status };
}

function part<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = className;
	node.textContent = text;
	return node;
}
