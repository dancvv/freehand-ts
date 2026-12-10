# FreeHandTS reference

[Home](../README.md) · [简体中文](../README.zh-CN.md) · [Compatibility](compatibility.md)

Installation details, runtime behavior, configuration, CLI, SDK and developer commands for FreeHandTS. Run source build and verification commands from the repository root.

## Requirements

- Node.js `>= 22.12.0`
- `git`

## Installation

### From npm

```sh
npm install -g freehandts
```

This installs the `fht` and `freehandts` executables with zero required runtime dependencies, providing the interactive TUI, headless runner, local web workspace (`fht web`), ACP v1 server (`fht acp`), JSONL RPC server (`fht --rpc`), and ESM SDK. On supported platforms (`darwin`, `linux`, `win32` on `arm64`/`x64`), npm also installs prebuilt `@lydell/node-pty` binaries as an optional dependency (no native compiler required) for the interactive terminal drawer in `fht web`. Pass `--omit=optional` for a pure zero-dependency CLI/ACP/SDK/web install (use `!<command>` in chat when the native PTY is omitted).

### From source

```sh
npm ci
npm run build
```

| Surface | Command (installed) | Command (from checkout) |
| :--- | :--- | :--- |
| Interactive terminal (TUI) | `fht` | `npm exec --offline -- fht` |
| Headless run | `fht -p "Run tests"` | `npm exec --offline -- fht -p "Run tests"` |
| Browser workspace | `fht web` | `npm exec --offline -- fht web` |
| ACP v1 stdio server | `fht acp` | `npm exec --offline -- fht acp` |
| Electron desktop app | [Packaged installers](../packages/desktop/PACKAGING.md) | `npm run desktop` |

On macOS, the packaged app bundles `"/Applications/FreeHandTS.app/Contents/MacOS/fht"`. On Debian/Ubuntu, the `.deb` package installs `/usr/bin/fht`. On Windows, run `.\fht.cmd` from the extracted application folder. See the [desktop guide](../packages/desktop/README.md) and [packaging guide](../packages/desktop/PACKAGING.md).

### Updating

```sh
fht update --check
fht update
```

`fht update` checks the `latest` dist-tag by default, detects how FreeHandTS is installed, and runs the matching global upgrade command for `npm`, `pnpm`, `bun`, or `yarn`. The short alias `fht` and full command `freehandts` behave identically. On supported platforms, `fht update` preserves `--omit=optional` when `@lydell/node-pty` is absent. Pass a dist-tag or exact semver version as `[target]`, for example `fht update next` or `fht update 0.2.0`.

Starting in 0.1.7, npm upgrades refresh cached version metadata. If an older CLI reports `ETARGET` for a newly published version, run `fht update --dry-run` and add `--no-prefer-offline --prefer-online` to the displayed npm install command. This preserves your installation prefix and optional dependency settings.

For local project installs, ephemeral runs (`npx`, `pnpm dlx`, and `bunx`), source checkouts, and unsigned desktop app bundles, `fht update` leaves files unchanged and prints the manual upgrade command or the GitHub Releases URL. Desktop installs verify published assets against GitHub Releases and do not fabricate missing installer links unless `--registry` is passed. In the desktop app, select `Help > Check for Updates...` (or the app menu on macOS) or click `Check for updates` in `About FreeHandTS`, which also works in `fht web`.

Supported flags: `--check`, `--dry-run`, `--json`, `--force`, and `--registry <URL>`. When `--registry` is omitted, `fht update` reads `FREEHANDTS_NPM_REGISTRY`, then `npm_config_registry`, and falls back to `https://registry.npmjs.org`. Registry lookups honor `HTTP_PROXY` and `HTTPS_PROXY`.

## Architecture

| Path | Package | Responsibility |
| :--- | :--- | :--- |
| `packages/core` | `@freehandts/core` | Zero-dependency ReAct agent loop, native providers (`openai-responses` HTTP SSE and WebSocket `response.steer`, `anthropic`, `gemini`, `openai-chat`), PKCE auth, optional compaction, and content-addressed `CallTrace` |
| `packages/host` | `@freehandts/host` | Session store (`~/.freehandts`), OS and container sandboxes (`SeatbeltBashExecutor`, `BubblewrapBashExecutor`, `DockerBashExecutor`), read-only Git index `Snapshots`, persistent Unix-socket `McpClient` daemon, hooks, user commands, and skill discovery |
| `packages/sdk` | `@freehandts/sdk` | `FreehandSession` programmatic controller, live event stream (`observeSession`), and `runJsonlRpcServer` |
| `packages/cli` | `@freehandts/cli` | `fht` / `freehandts` CLI, `CSI ?2026h` differential TUI, headless `-p` / `--json` modes, `fht acp`, `fht web`, and management subcommands |
| `packages/desktop` | `@freehandts/desktop` | Cross-platform Electron workbench and standalone HTTP/WebSocket browser server |
| `dist/freehandts-runtime.mjs` | — | Self-contained single-file container runtime built by `scripts/bundle-container.mjs` |
| `integrations/harbor` | `freehandts-harbor` | Optional host-only Python adapter (`freehandts_harbor:FreehandTSAgent`) for Harbor benchmarks |
| `dist/npm-package` | `freehandts` | Standalone npm distribution (zero required dependencies; optional prebuilt `@lydell/node-pty` for `fht web` terminal) built by `scripts/build-npm-package.mjs` |

## Runtime Contract & Upstream Compatibility

The compatibility baseline is Microsoft FreeHand at [`a60d2bf0`](https://github.com/microsoft/FreeHand/tree/a60d2bf0c0f1d26d81b2767942be0ee86b394fa9).

- **Minimal model surface:** A headless run starts with the verbatim upstream prompt and a single `bash` tool. The model selects its own commands, per-call `timeout_s`, background jobs, and context pruning. MCP tools are invoked through the shell.
- **Model-managed context:** Before each request, the runtime checks `transcript.json` for model edits and adopts valid changes. If the provider API rejects an edited transcript, the runtime restores the last accepted transcript and appends an error note.
- **Per-turn meter:** After each turn, the runtime appends token usage (including cached share), cost when known, context size, and elapsed time. A completed text reply without tool calls ends the turn; a reply truncated by `max_output_tokens` continues automatically.
- **Opt-in compaction and trust:** Automatic compaction is disabled by default. Interactive sessions append the upstream progress instructions and include project `AGENTS.md`, commands, and skills only when the workspace directory is trusted. In trusted workspaces, FreeHandTS also discovers upstream-compatible `.freehand/skills` and `.freehand/commands` directories at lower precedence than native `.freehandts/skills` and `.freehandts/commands` (lowest to highest: `~/.freehandts/*` < `<gitRoot>/.agents/skills` < `<gitRoot>/.freehand/*` < `<gitRoot>/.freehandts/*` < `<cwd>/.agents/skills` < `<cwd>/.freehand/*` < `<cwd>/.freehandts/*`). Untrusted workspaces never load project commands or skills from either directory.

Intentional differences from upstream:

- **Isolated state directory:** Sessions, credentials, traces, and snapshots live in `~/.freehandts` (overridable via `FREEHANDTS_HOME`), keeping state separate from the upstream Python CLI.
- **Turn-preserving rollback:** When an API rejects an edited `transcript.json`, rollback preserves the current turn's completed tool calls and outputs instead of discarding them.
- **Between-turn config reload:** Between turns, the runtime reloads `config.json` (and `prompt.md` when configuration changes) so model or effort switches made from another client process take effect immediately.
- **Queue-first GUI:** In the browser and desktop workspace, sending a message during a running turn queues a separate follow-up. Use the explicit steering action to change the running turn. The terminal keymap retains upstream FreeHand behavior.
- **Rewind context recovery:** Rewinding past the initial message that carried the `<context>` block clears `context_sent`, even if a pre-turn `!command` entry precedes it.
- **Optional sandboxes:** Host Bash is the default (`host`). Sessions can opt into OS-level isolation (`native`: macOS Seatbelt or Linux Bubblewrap) or container isolation (`docker`, reusing a session container across Bash calls).

The sandbox mode is saved with the session. An installed CLI can print its version inside a native sandbox even when its installer or sign-in command needs to write outside the permitted directories. For example, a Homebrew upgrade writes to the Homebrew prefix. Run that operation in your local terminal when the session reports `Operation not permitted`.

## Cloud connections

Use the service name that matches your deployment's API. Add `--default` to select the connection for new conversations.

| API | Example |
| --- | --- |
| Bedrock Claude | `fht login bedrock --region us-east-1` |
| Bedrock OpenAI-compatible | `fht login bedrock-openai --region us-east-1` |
| Azure OpenAI | `fht login azure --resource YOUR_RESOURCE --deployment YOUR_DEPLOYMENT` |
| Azure Foundry Claude | `fht login azure-claude --resource YOUR_RESOURCE --deployment YOUR_DEPLOYMENT` |
| Vertex AI | `fht login vertex --project YOUR_PROJECT --location global` |
| Vertex Claude | `fht login vertex-claude --project YOUR_PROJECT --location global` |

For Vertex, configure Google Application Default Credentials for the account or workload that will run FreeHandTS. Local developers can use `gcloud auth application-default login`. An npm installation needs the optional `google-auth-library` dependency for Vertex. In the desktop and browser apps, select a preset in the connection settings and enter the same region, resource, deployment or project.

## Browser and terminal controls

`fht web --no-open` prints the launch link. Open the complete link, including its fragment, in the browser you want to use. Refreshing the tab keeps it connected. Settings and the sidebar can show the signed-in Codex CLI account's subscription windows and reset times.

In the TUI, the timer beside `Waiting for …` starts when you send the current message and continues through tool calls. Press Enter to add instructions to the current run, Ctrl+Enter to queue the next message, or Esc to interrupt. Use `/copy select` or Alt+S to select part of a conversation in the same terminal. Drag across wrapped lines to copy the source text with its original line breaks.

## CLI Reference

Run `fht --help` for the full set of options. For an existing compatible endpoint, a new session can select the protocol with `--provider <openai-responses|openai-chat|anthropic|gemini>`, the model with `--model <SLUG>`, and the server base URL with `--api-base <URL>`. Use `--api-key-env <VAR>` to name an environment variable containing that provider's API key. The endpoint must support the selected protocol. Keep the key out of command-line arguments and shared logs.

```sh
# Interactive TUI in the current directory
fht

# Continue the latest session, open the interactive picker, or resume by ID
fht -c
fht --resume
fht --resume SESSION_ID

# Headless task (activity on stderr, final answer on stdout)
fht -p "Fix the failing parser test"

# Headless structured NDJSON event stream (schema v1)
fht -p "Inspect test failures" --json

# Local browser workbench
fht web

# Native Agent Client Protocol (ACP v1) server over stdio
fht acp

# Stdin/stdout JSONL RPC server
fht --rpc

# List, export (Markdown or standalone rich HTML), and follow sessions
fht sessions --limit 10
fht sessions export SESSION_ID --html -o session.html
fht sessions export SESSION_ID --format html
fht sessions follow SESSION_ID --json

# Register and call an MCP server
fht mcp add files --persistent -- npx -y @modelcontextprotocol/server-filesystem .
fht mcp tools files
fht mcp call files list_allowed_directories '{}'

# Diagnostics, live provider check (incurs API usage/cost), trace verification, and storage cleanup
fht doctor
fht check
fht check conn:my-connection
fht trace SESSION_ID --verify
fht gc --dry-run
```

Interactive TUI shortcuts and slash commands:

- **During a reply:** `Enter` steers the running turn; `/queue <text>` queues the next turn; `/retract` withdraws pending input; `Esc` / `Ctrl+C` interrupts.
- **Inspection & files:** `/files` browses project files; `/instructions` views or edits `AGENTS.md`; `/quote` quotes an earlier message; `Ctrl+O` expands Bash output.
- **Shell & history:** `!cmd` runs a shell command and shares output with the model; `!!cmd` runs locally only; `/diff` inspects turn changes; `/undo` reverts the last turn's file changes.

## SDK Usage

Install `freehandts` in your project (pass `--omit=optional` if you do not need the optional web PTY). JavaScript consumers need no extra packages; TypeScript projects compiling against the published ESM declarations (`strict` / `NodeNext`) also need Node's ambient types (`@types/node >= 22`, declared as an optional peer dependency so runtime and CLI installs remain dependency-free):

```sh
npm install freehandts
# TypeScript projects:
npm install -D @types/node
```

```ts
import { FreehandSession } from "freehandts";

const session = FreehandSession.open({ cwd: process.cwd() });

for await (const event of session.submitStream("Run the unit tests and summarize failures")) {
	if (event.type === "text_delta") {
		process.stdout.write(event.delta);
	}
}
```

## Harbor Benchmarks

The optional host-only Python adapter in [`integrations/harbor`](../integrations/harbor/README.md) runs `dist/freehandts-runtime.mjs` inside Harbor task containers (Node.js `>= 22.12.0` required in the container; no Python or Harbor dependency is added to `fht`):

```sh
npm run build
uv pip install --python /path/to/harbor-venv/bin/python ./integrations/harbor
harbor run -p tasks/<task> -a freehandts_harbor:FreehandTSAgent -m openai/gpt-6-astra --ak reasoning_effort=high
```

## Build, Test & Verification

```sh
# Build all workspaces, container runtime bundle, and desktop assets
npm run build

# Typecheck, prompt/schema SHA256 invariants, and zero-dependency core check
npm run check

# Run core, host, SDK, CLI, and ACP test suites
npm test

# Run desktop unit tests
npm run test:desktop

# Build and smoke-test the standalone npm package (omitted-optional and staged PTY paths)
npm run build:npm
npm run verify:npm

# Replay fixed responses against upstream Python FreeHand on loopback (no API key required)
npm run check:reference -- ../FreeHand
```

Set `FREEHANDTS_TEST_DOCKER_IMAGE` (for example `node:25-slim`, with `bash` and `setsid` available) when running `npm test` to include live Docker executor tests.

## Attribution & License

The agent architecture, prompt, Bash interface, and model-managed transcript design originate from **“Freehand: The Bitter Lesson Comes to Agent Harnesses” (2026)** by Zezi Zeng, Yuke Zhao, Muzhao Tian, Yifan Yang, Qi Dai, Bei Liu, Kai Qiu, Bohan Zhuang, Jihua Zhu, and Chong Luo ([arXiv:2612.02442](https://arxiv.org/abs/2612.02442) · [Upstream BibTeX](https://github.com/microsoft/FreeHand/blob/a60d2bf0c0f1d26d81b2767942be0ee86b394fa9/README.md#citation)). Optional context compaction derives from [pi-mono](https://github.com/badlogic/pi-mono) via FreeHand.

Released under the [MIT License](../LICENSE). See [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) for third-party notices.
