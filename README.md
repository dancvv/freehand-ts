# freehand-ts

`freehand-ts` is an independently maintained TypeScript port of **Microsoft FreeHand**. The original authors introduced the agent design, Bash interface, prompt and model-managed transcript. This project adapts their MIT-licensed implementation and adds a TypeScript SDK, terminal UI and Electron desktop client. Microsoft maintains the upstream Python project. [Upstream repository](https://github.com/microsoft/FreeHand) · [Original paper](https://arxiv.org/abs/2612.02442)

The terminal and desktop share the same session controller. The desktop adds per-session drafts, a worktree terminal and line comments on a turn’s file changes. Selected output and comments enter the model conversation when you send them. [Design review and scope (中文)](docs/shell-ade-design-review.md)

## Run from source

Install Node.js 22.12 or newer and Git. From this checkout, build once and open either client.

```sh
npm ci
npm run build
node packages/cli/dist/bin.js --help
npm run desktop
```

To start an interactive terminal session, use `node packages/cli/dist/bin.js`. Desktop **Settings** configures the model connection and the Bash environment. Both clients read the same sessions and respect `FREEHAND_HOME`. A fresh install uses host Bash with your account’s permissions, as in upstream FreeHand. Choose Native sandbox or Docker for an isolated session. Existing installations retain their configured policy or legacy native default. For distributable Windows, macOS and Linux packages, see the [desktop build and installation guide](packages/desktop/PACKAGING.md).

## Model-facing invariants

The compatibility target is Microsoft FreeHand at `bce1caca`. The model chooses its workflow, shell commands, per-command timeouts, and what to retain in context. We compare requests and results using fixed responses. Those checks cover specific scenarios and entry points. [Pinned upstream source](https://github.com/microsoft/FreeHand/tree/bce1caca2b0344693f3335288b000fea919edae6)

- A headless run starts with the upstream prompt and one model-facing tool, `bash`. MCP tools are reachable through the shell.
- The agent reads edits to the provider-native `transcript.json` before its next request, preserving the current turn's tool calls and results. A rejected edit rolls back with a note to the model.
- The meter reports the last request's input size and cumulative usage, cost when known, and elapsed time. A completed text reply with no tool call ends the turn. A truncated reply continues.
- Automatic compaction is off by default. Interactive sessions add the upstream progress instructions and include the person's project instructions in the first user message when the folder is trusted.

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
| `packages/cli` | `freehand` and `fh` binary, `CSI ?2026h` differential TUI, OKLCH `ContextSlam` renderer, headless `-p` and `--json` modes, and subcommands |
| `packages/desktop` | Electron desktop client for Windows, macOS and Linux. It shares the CLI's model settings, saved sessions and Bash runtime. |
| `dist/freehand-runtime.mjs` | Single-file executable container bundle built by `scripts/bundle-container.mjs` |

## Build and test

Require Node.js `>= 22.12.0` and `git`.

```bash
npm ci
npm run check
npm test
```

Start the desktop client with `npm run desktop`. To continue a desktop session in the terminal, copy its resume command from **Session details**. See the [desktop guide](packages/desktop/README.md) and [platform packaging instructions](packages/desktop/PACKAGING.md).

The Docker executor reuses a container across Bash calls so detached jobs can finish. Removing the session with `sessions rm` also removes its containers. The image needs Bash and `setsid` (util-linux). To include the live Docker regression, set `FREEHAND_TEST_DOCKER_IMAGE` to a locally available image, for example `node:25-slim`, when running `npm test`.

## CLI reference

These examples use the workspace's `freehand` executable after the build. Run them from the checkout.

```bash
# Interactive session in the current directory
node packages/cli/dist/bin.js

# Headless task (activity on stderr, summary on stdout)
node packages/cli/dist/bin.js -p "Fix the failing parser test"

# Headless NDJSON stream (schema v1)
node packages/cli/dist/bin.js -p "Inspect test failures" --json

# Stdin-stdout JSONL RPC server for IDEs and orchestrators
node packages/cli/dist/bin.js --rpc

# Follow the current or last interactive turn from another process
node packages/cli/dist/bin.js sessions follow SESSION_ID --json

# Environment and sandbox self-check (zero network calls)
node packages/cli/dist/bin.js doctor

# Verify content-addressed CallTrace request hashes
node packages/cli/dist/bin.js trace --verify

# Register and call an MCP server from bash
node packages/cli/dist/bin.js mcp add files --persistent -- npx -y @modelcontextprotocol/server-filesystem .
node packages/cli/dist/bin.js mcp tools files
node packages/cli/dist/bin.js mcp call files list_allowed_directories '{}'
```

The read-only follow command streams events with a run ID and sequence number. To reconnect, add `--run RUN_ID --after SEQUENCE`. The SDK exposes the same feed through `observeSession`; JSONL RPC advertises protocol version 1 and accepts an `observe` request. The host keeps a bounded window for the two most recent interactive runs. A gap marks omitted events. Closing an observer lets the session owner continue.

## SDK usage

```ts
import { FreehandSession } from "@freehand/sdk";

// Use the connection and model configured in FreeHand settings.
const session = FreehandSession.open({ cwd: process.cwd() });

for await (const event of session.submitStream("Run the unit tests and summarize failures")) {
	if (event.type === "text_delta") {
		process.stdout.write(event.delta);
	}
}
```

## Attribution and license

If you cite the agent design, cite **Zezi Zeng and coauthors, “Freehand: The Bitter Lesson Comes to Agent Harnesses” (2026)**. The upstream README provides the full author list and BibTeX entry. The optional context-compaction code also derives from pi-mono via FreeHand. The source and packaged clients retain the applicable notices. [Upstream citation](https://github.com/microsoft/FreeHand#citation) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
