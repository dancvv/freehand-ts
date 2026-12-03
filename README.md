# freehand-ts

`freehand-ts` is a TypeScript implementation of [Microsoft FreeHand](https://github.com/microsoft/FreeHand) (`arXiv:2612.02442`). It keeps FreeHand's model-facing contract unchanged while providing strict TypeScript packages, operating-system sandboxes, read-only Git index snapshots, a programmatic SDK, and a JSONL RPC server.

## Model-facing invariants

`scripts/check-invariants.mjs` checks these rules on every build:

- `VERBATIM_PROMPT` in `packages/core/src/prompt.ts` matches FreeHand's 7-line system prompt byte for byte.
- `toolSpecs()` exposes `bash` as the sole model-facing tool.
- `transcript.json` stays in the active provider's wire format (`openai-responses`, `anthropic`, `gemini`, or `openai-chat`).
- `@freehand/core` has zero external runtime dependencies and bundles into `dist/freehand-runtime.mjs`.
- Source and test files under `packages/` and `tests/` contain zero `any` types.

## Workspace layout

| Path | Description |
| :--- | :--- |
| `packages/core` | Zero-dependency agent loop, providers (`openai-responses` HTTP SSE and WebSocket `response.steer`, `anthropic`, `gemini`, `openai-chat`), PKCE sign-in, and content-addressed `CallTrace` |
| `packages/host` | OS sandboxes (`SeatbeltBashExecutor`, `BubblewrapBashExecutor`, `DockerBashExecutor`), `Snapshots` (`objects/info/alternates` and `GIT_INDEX_FILE` read-only diffs), persistent `McpClient` proxy, hooks, and session store |
| `packages/sdk` | `FreehandSession` programmatic controller and `runJsonlRpcServer` stdin-stdout JSONL server |
| `packages/cli` | `freehand` and `fh` binary, `CSI ?2026h` differential TUI, OKLCH `ContextSlam` renderer, headless `-p` and `--json` modes, and subcommands |
| `dist/freehand-runtime.mjs` | Single-file executable container bundle built by `scripts/bundle-container.mjs` |

## Build and test

Require Node.js `>= 22.12.0` and `git`.

```bash
npm install
npm run check
npm test
```

## CLI reference

```bash
# Interactive session in the current directory
npx freehand

# Headless task (activity on stderr, summary on stdout)
npx freehand -p "Fix the failing parser test"

# Headless NDJSON stream (schema v1)
npx freehand -p "Inspect test failures" --json

# Stdin-stdout JSONL RPC server for IDEs and orchestrators
npx freehand --rpc

# Environment and sandbox self-check (zero network calls)
npx freehand doctor

# Verify content-addressed CallTrace request hashes
npx freehand trace --verify

# Register and call an MCP server from bash
npx freehand mcp add localdb --persistent -- npx -y @modelcontextprotocol/server-sqlite test.db
npx freehand mcp tools localdb
npx freehand mcp call localdb read_query '{"query":"SELECT 1"}'
```

## SDK usage

```ts
import { FreehandSession } from "@freehand/sdk";

const session = FreehandSession.open({
	cwd: process.cwd(),
	sandbox: "native",
	overrides: {
		provider: "openai-responses",
		model: "gpt-6.1-sol",
	},
});

for await (const event of session.submitStream("Run the unit tests and summarize failures")) {
	if (event.type === "text_delta") {
		process.stdout.write(event.delta);
	}
}
```
