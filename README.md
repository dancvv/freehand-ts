# <img src="packages/desktop/assets/app-mark.png" width="40" height="40" align="absmiddle" alt=""> FreeHandTS

FreeHandTS is an unofficial, community-maintained TypeScript port of **Microsoft FreeHand**. The original authors introduced the agent design, Bash interface, prompt and model-managed transcript. This project adapts their MIT-licensed implementation and adds a TypeScript SDK, terminal UI and Electron desktop client. Microsoft maintains the upstream Python project and does not sponsor or endorse this port. [Upstream repository](https://github.com/microsoft/FreeHand) · [Original paper](https://arxiv.org/abs/2612.02442)

The terminal and desktop share a session controller. In the desktop workbench you can keep several projects open, switch task tabs while a reply streams, quote a passage into a draft, and send a correction to the current turn or queue a new one. Each session has its own working directory, terminal and change review. [Desktop guide](packages/desktop/README.md) · [Product requirements and verification (中文)](docs/ade-must-have.md)

## Install from npm

Requires Node.js 22.12 or newer and Git.

```sh
npm install -g freehandts
```

This installs the `freehandts` and `fht` commands with zero external runtime dependencies, including the interactive TUI (`fht`), local browser workspace (`fht web`), native Agent Client Protocol v1 server (`fht acp`), and ESM SDK (`import { FreehandSession } from "freehandts"`).

```sh
# Launch interactive terminal (TUI)
fht

# Launch local browser workspace (no Python or Electron required)
fht web

# Run native ACP v1 stdio server (for Zed and ACP-compatible editors)
fht acp
```

## Run from source

Install Node.js 22.12 or newer and Git. Build once from this checkout.

```sh
npm ci
npm run build
```

| Client | Launch from this checkout |
| --- | --- |
| Interactive terminal (TUI) | `npm exec --offline -- fht` |
| Desktop workbench | `npm run desktop` |

In the TUI, `/files` browses the current project, `/quote` quotes a previous question or answer, and **Ctrl+O** expands Bash output. During a reply, **Enter** adds to the current turn. Use `/queue <text>` to send a separate question next, or `/retract` to retrieve pending input. To continue a desktop conversation, choose **Copy resume command** from its session menu. [Terminal screenshot](docs/design/tui-terminal.png) · [Quoting a line from an answer](docs/design/tui-quote.png)

The full CLI command is `freehandts` and its short name is `fht`. With the CLI on your PATH, run `fht` in any project folder to open the TUI or `fht -c` to continue the latest session. On macOS the app bundles `"/Applications/FreeHandTS.app/Contents/MacOS/fht"`. The Linux DEB installs `/usr/bin/fht`. In Windows PowerShell, run `.\fht.cmd` from the extracted app folder. [Package installation guide](packages/desktop/PACKAGING.md)

Desktop **Settings** configures the model connection and the Bash environment. Both clients share sessions in `~/.freehandts` and respect `FREEHANDTS_HOME`. This data directory is independent of the upstream Python project. By default, `bash` runs host Bash with your account’s permissions, as in upstream FreeHand. Choose Native sandbox or Docker for an isolated session; explicit `sandbox` settings and legacy FreeHandTS installations with existing TS sandbox or UI state retain their policy.

## Model-facing invariants

The compatibility target is Microsoft FreeHand at `6d09ca7`. The model chooses its workflow, shell commands, per-command timeouts, and what to retain in context. We compare requests and results using fixed responses. Those checks cover specific scenarios and entry points. [Pinned upstream source](https://github.com/microsoft/FreeHand/tree/6d09ca72f4cf954d5481a33acbbbbed53ac6b76e)

- A headless run starts with the upstream prompt and one model-facing tool, `bash`. MCP tools are reachable through the shell.
- The agent reads edits to the provider-native `transcript.json` before its next request, preserving the current turn's tool calls and results. A rejected edit rolls back with a note to the model.
- The meter reports the last request's input size and cumulative usage, cost when known, and elapsed time. A completed text reply with no tool call ends the turn. A truncated reply continues.
- Automatic compaction is off by default. Interactive sessions add the upstream progress instructions and include the person's project instructions in the first user message when the folder is trusted.

Intentional differences from upstream `6d09ca7`:

- When the API rejects an edited transcript, rollback keeps the current turn's tool calls and results rather than restoring the last accepted transcript and dropping them.
- Between turns, the runtime re-reads `config.json` (and `prompt.md` when the config changed) so a model switch made in another FreeHandTS process takes effect, whereas upstream reads them only at startup.
- The first-message context block is also re-sent after a rewind that removes the message carrying it when a shared `!` command came first, whereas upstream re-sends it only after rewinding to an empty transcript.
- An existing FreeHandTS installation with TS-only sandbox state keeps its native sandbox default.

`npm run check` verifies the pinned base and progress prompts, complete Bash schema, headless defaults, dependency-free core and TypeScript invariants. The tests exercise runtime, provider, SDK and CLI behavior. To replay the same five model responses against the upstream Python runtime and the built TS runtime, run the following with Python 3.9+, Git, tar, Bash and an upstream checkout containing the pinned commit.

```bash
npm run check:reference -- ../FreeHand
```

The check runs on loopback, compares full model requests, saved context, tool output files, meter values and the final answer, and checks the first user context for trusted and untrusted folders. The responses are fixed test fixtures. No API key is required.

## Workspace layout

| Path | Description |
| :--- | :--- |
| `packages/core` | Zero-dependency agent loop, providers (`openai-responses` HTTP SSE and WebSocket `response.steer`, `anthropic`, `gemini`, `openai-chat`), PKCE sign-in, and content-addressed `CallTrace` |
| `packages/host` | OS sandboxes (`SeatbeltBashExecutor`, `BubblewrapBashExecutor`, `DockerBashExecutor`), `Snapshots` (`objects/info/alternates` and `GIT_INDEX_FILE` read-only diffs), persistent `McpClient` proxy, hooks, and session store |
| `packages/sdk` | `FreehandSession` programmatic controller and `runJsonlRpcServer` stdin-stdout JSONL server |
| `packages/cli` | `freehandts` and `fht` CLI commands, `CSI ?2026h` differential TUI, OKLCH `ContextSlam` renderer, headless `-p` and `--json` modes, and subcommands |
| `packages/desktop` | Electron desktop client for Windows, macOS and Linux. It shares the CLI's model settings, saved sessions and Bash runtime. |
| `dist/freehandts-runtime.mjs` | Single-file executable container bundle built by `scripts/bundle-container.mjs` |

## Build and test

Require Node.js `>= 22.12.0` and `git`.

```bash
npm ci
npm run check
npm test
```

Start the desktop client with `npm run desktop`. To continue a desktop session in the terminal, copy its resume command from **Session details**. See the [desktop guide](packages/desktop/README.md) and [platform packaging instructions](packages/desktop/PACKAGING.md).

Open **Files** to browse the active session’s working directory, preview a file, and add its relative path to your draft. **Instructions** shows the user and project rules and the skill index on disk. In an interactive terminal, use `/files` and `/instructions`. Use `/instructions edit` to maintain the local rule in a trusted project. Changes to a rule apply when FreeHandTS next builds initial context for an empty conversation. See the [project workbench design and verification](docs/project-workbench.md).

The Docker executor reuses a container across Bash calls so detached jobs can finish. Removing the session with `sessions rm` also removes its containers. The image needs Bash and `setsid` (util-linux). To include the live Docker regression, set `FREEHANDTS_TEST_DOCKER_IMAGE` to a locally available image, for example `node:25-slim`, when running `npm test`.

## CLI reference

These examples assume `fht` is on your PATH. From a source checkout after building, use `npm exec --offline -- fht` in its place.

```bash
# Interactive session in the current directory
fht

# Headless task (activity on stderr, summary on stdout)
fht -p "Fix the failing parser test"

# Headless NDJSON stream (schema v1)
fht -p "Inspect test failures" --json

# Native Agent Client Protocol (ACP v1) server over stdio
fht acp

# Local browser workspace (zero Python required)
fht web

# Stdin-stdout JSONL RPC server for IDEs and orchestrators
fht --rpc

# Follow the current or last interactive turn from another process
fht sessions follow SESSION_ID --json

# Environment and sandbox self-check (zero network calls)
fht doctor

# Verify content-addressed CallTrace request hashes
fht trace --verify

# Register and call an MCP server from bash
fht mcp add files --persistent -- npx -y @modelcontextprotocol/server-filesystem .
fht mcp tools files
fht mcp call files list_allowed_directories '{}'
```

The read-only follow command streams events with a run ID and sequence number. To reconnect, add `--run RUN_ID --after SEQUENCE`. The SDK exposes the same feed through `observeSession`; JSONL RPC advertises protocol version 1 and accepts an `observe` request. The host keeps a bounded window for the two most recent interactive runs. A gap marks omitted events. Closing an observer lets the session owner continue.

## SDK usage

```ts
import { FreehandSession } from "freehandts";

// Use the connection and model configured in FreeHandTS settings.
const session = FreehandSession.open({ cwd: process.cwd() });

for await (const event of session.submitStream("Run the unit tests and summarize failures")) {
	if (event.type === "text_delta") {
		process.stdout.write(event.delta);
	}
}
```

## Attribution and license

The original paper, **“Freehand: The Bitter Lesson Comes to Agent Harnesses” (2026)**, is by Zezi Zeng, Yuke Zhao, Muzhao Tian, Yifan Yang, Qi Dai, Bei Liu, Kai Qiu, Bohan Zhuang, Jihua Zhu and Chong Luo. [Paper](https://arxiv.org/abs/2612.02442) · [Upstream BibTeX](https://github.com/microsoft/FreeHand/blob/6d09ca72f4cf954d5481a33acbbbbed53ac6b76e/README.md#citation)

The optional context-compaction code also derives from pi-mono via FreeHand. Open **About FreeHandTS** from the desktop title bar to read the project license and third-party notices offline. [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
