// Prompt text and Bash schema from Microsoft FreeHand (prompt.md, session.py, runtime/agent.py).
// Copyright (c) Microsoft Corporation. SPDX-License-Identifier: MIT

export function withoutContextPrefix(text: string): string {
	if (!text.startsWith("<context>")) return text;
	const end = /^<context>\r?\n<environment>/.test(text)
		? /<\/(?:environment|user_instructions|project_instructions|skills|mcp_servers)>\r?\n<\/context>(?:\r?\n){0,2}/
		: /<\/context>(?:\r?\n){0,2}/;
	const match = end.exec(text);
	return match ? text.slice(match.index + match[0].length) : text;
}

export const VERBATIM_PROMPT = [
	"You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.",
	"",
	"Tool: bash.",
	"",
	"Your editable context is stored in {transcript_path}. The framework writes it after every turn. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work. To view an image, add it as {image_part} to {transcript_path}; you will see it on the next turn.",
	"",
	"After each turn the framework appends one line with the turn number, the current context size, tokens and cost so far, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.",
	"",
].join("\n");

export const INTERACTIVE_NOTE =
	"\nThis is an interactive session with a person. A reply without a tool call ends your turn and is shown to them; their next message continues the session.\n";

export const DISPLAY_NOTE = [
	"",
	"## Displaying images",
	"",
	"In the web and desktop interfaces, show a local image in your reply with `![description](path/to/image.png)`.",
	"Paths can be absolute or relative to the working directory. Images must be in the working directory, session directory,",
	"or system temporary directory. Adding an image to your transcript lets you inspect it; it does not display it in your",
	"reply.",
	"",
].join("\n");

export interface ToolSpec {
	readonly type: "function";
	readonly name: "bash";
	readonly description: string;
	readonly parameters: {
		readonly type: "object";
		readonly properties: Record<
			string,
			{
				readonly type: string;
				readonly description?: string;
			}
		>;
		readonly required: readonly string[];
		readonly additionalProperties: false;
	};
}

export function toolSpecs(user: string = "root", options?: { readonly includeDescription?: boolean }): [ToolSpec] {
	const includeDescription = options?.includeDescription ?? true;
	const properties: Record<string, { readonly type: string; readonly description?: string }> = {
		command: { type: "string" },
		timeout_s: { type: "integer", description: "seconds before the command is killed" },
	};
	const required: string[] = ["command"];
	if (includeDescription) {
		properties["description"] = {
			type: "string",
			description:
				"Required: a clear, concise description of what this command does, in active voice and in the " +
				"person's language. Never use words like 'complex' or 'risk'; just describe what it does. " +
				"Use plain words, not internal reasoning. Do not echo the command's text, flags or file paths: " +
				"the person often reads this description without seeing the command. " +
				"For simple commands (git, npm, standard CLI tools), keep it brief (about 5–10 English words, " +
				"or similarly concise in the person's language): " +
				"ls → 'List files in current directory'; git status → 'Show working tree status'; " +
				"npm install → 'Install package dependencies'. " +
				"For commands harder to parse at a glance (pipes, obscure flags, etc.), add enough context to " +
				"clarify what they do: find . -name '*.tmp' -delete → 'Find and delete temporary files recursively'; " +
				"git reset --hard origin/main → 'Discard all local changes and match remote main'; " +
				"curl -s url | jq '.data[]' → 'Fetch JSON from URL and extract data array elements'.",
		};
		required.push("description");
	}
	return [
		{
			type: "function",
			name: "bash",
			description:
				`Run a bash command (bash -lc) as ${user} in the workdir from config.json. Returns combined stdout+stderr and the ` +
				"exit code; the process group is killed after timeout_s seconds (default from config.json). For a job that " +
				"should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 &  then read LOG later.",
			parameters: {
				type: "object",
				properties,
				required,
				additionalProperties: false,
			},
		},
	];
}

export function renderPrompt(options: {
	readonly rawPrompt: string;
	readonly transcriptPath: string;
	readonly imagePartLabel: string;
	readonly progressPrompt?: string;
}): string {
	const filled = options.rawPrompt
		.replaceAll("{transcript_path}", () => options.transcriptPath)
		.replaceAll("{image_part}", () => options.imagePartLabel);
	return options.progressPrompt ? filled + options.progressPrompt : filled;
}
