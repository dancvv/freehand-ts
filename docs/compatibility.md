# Upstream compatibility

[Back to FreeHandTS](../README.md) · [Desktop releases](../packages/desktop/PACKAGING.md)

FreeHandTS is an independent TypeScript implementation of Microsoft FreeHand. The core design comes from [Freehand: The Bitter Lesson Comes to Agent Harnesses](https://arxiv.org/abs/2612.02442). This page describes what is covered by the port and the evidence supporting that claim.

The comparison below is pinned to [FreeHandTS v0.1.5](https://github.com/dancvv/freehand-ts/tree/v0.1.5) (commit `82fa40155a5634c52d6c749e24c80e31baff20f8`) and [upstream FreeHand a60d2bf0](https://github.com/microsoft/FreeHand/tree/a60d2bf0c0f1d26d81b2767942be0ee86b394fa9). A fixed reference makes compatibility checks reproducible as both projects develop. The upstream [usage](https://github.com/microsoft/FreeHand/blob/a60d2bf0c0f1d26d81b2767942be0ee86b394fa9/docs/usage.md) and [configuration](https://github.com/microsoft/FreeHand/blob/a60d2bf0c0f1d26d81b2767942be0ee86b394fa9/docs/config.md) describe that baseline.

## Runtime and model protocols

| Capability | FreeHandTS status | Verification |
| --- | --- | --- |
| Base prompt, single Bash tool, interactive progress prompt and headless defaults | **Reference matched**. The prompts, real `{transcript_path}` expansion, and tool schema are pinned to the upstream hashes. | [Invariant check](../scripts/check-invariants.mjs), [Reference replay](../scripts/check-reference.mjs) |
| Native, model-editable transcript | **Reference matched**. The model can revise `transcript.json` between requests or mid-turn (`items + tail`), with compaction preserving `transcript.last_good.json` until accepted and provider-rejected edits rolling back cleanly. | [Reference replay](../scripts/check-reference.mjs), [durability tests](../tests/src/session-durability.test.ts) |
| Headless, terminal and graphical startup | **Reference matched** for the fixture configurations, prompts and trusted/untrusted first-message context, with separate FreeHandTS state paths (`~/.freehandts`). | [Reference replay](../scripts/check-reference.mjs), [entry tests](../tests/src/parity-entries.test.ts) |
| Turn completion, truncated replies, command timeout and bounded output | **Reference matched** for the scripted five-request conversation. | [Reference replay](../scripts/check-reference.mjs) |
| Token and cost accounting | **Reference matched** for fixture usage, cache breakdown, estimated prices, unknown-cost `max_cost_usd` handling, and final result. | [Reference replay](../scripts/check-reference.mjs), [runtime tests](../tests/src/parity-runtime.test.ts) |
| OpenAI Responses, Anthropic Messages, OpenAI-compatible Chat Completions, Cloud presets and Copilot | **Reference checked** for request bodies, WebSocket live `response.steer` (including HTTP(S) `CONNECT` proxy tunneling), headers, processing tier, model switching, arbitrary `reasoning_effort` passthrough, and native image handling. | [Reference replay](../scripts/check-reference.mjs), [provider tests](../tests/src/parity-providers.test.ts), [service-tier tests](../tests/src/service-tier.test.ts) |
| Native Gemini API | **Extension**. FreeHandTS has a direct Gemini provider in addition to compatible gateways. It has dedicated wire-format tests. | [Gemini provider](../packages/core/src/providers/gemini.ts), [provider tests](../tests/src/parity-providers.test.ts) |
| Optional context compaction | **Reference matched**. Disabled by default, with last-resort overflow fallback compaction at the context edge and `editedPending` rollback protection. | [Invariant check](../scripts/check-invariants.mjs), [settings tests](../packages/desktop/test/settings-parity.test.mjs) |
| Commands, project instructions, skills, hooks, auto-title and MCP | **Reference matched**. Trusted first-message context, `disable-model-invocation` skills, `fnmatch` `shell_environment_policy`, post-first-turn `auto_title` (`session_titles`), hooks, and persistent/session-scoped MCP. | [Reference replay](../scripts/check-reference.mjs), [host tests](../tests/src/u4-host.test.ts) |
| Git snapshots, undo, rewind and historical branching | **Reference matched with client extensions**. Shared workdir snapshot store with alternates, line/user-edit-aware undo/rewind, plus cross-restart overwritten backup and preview tokens. | [History actions](../tests/src/history-actions.test.ts), [snapshot tests](../tests/src/snapshot-line-aware-undo.test.ts) |
| Credentials, local settings and model preferences | **Reference aligned with separate store**. ChatGPT OAuth (including remote refresh-token revocation on logout), Google ADC with transient retry, Copilot SDK, API keys and gateways stored in `~/.freehandts`. | [Desktop settings tests](../packages/desktop/test/settings.test.mjs), [model picker tests](../packages/desktop/test/model-picker-scope.test.mjs) |

The replay checks selected behaviors against the Python implementation, and the remaining tests cover TypeScript behavior in defined fixtures. Neither set establishes identical behavior for every model, provider or operating system.

## Clients and developer integration

| Capability | FreeHandTS v0.1.5 | Verification |
| --- | --- | --- |
| Terminal UI and headless automation | **Implemented**. Interactive and resumed sessions, streaming output, follow-ups, cancellation, file/quote selection, plain and JSONL headless output. | [Terminal client tests](../tests/src/terminal-client.test.ts), [TUI interaction tests](../tests/src/tui-ade-actions.test.ts), [headless output tests](../tests/src/headless-entry-parity.test.ts) |
| Browser and desktop workbench | **Implemented**. Shared session history, project navigation, model configuration, file previews, turn diffs, Git and terminal. The desktop uses a single workbench window. | [Desktop guide](../packages/desktop/README.md), [workbench tests](../packages/desktop/test/workbench-features.test.mjs), [multi-session tests](../packages/desktop/test/multi-session.test.mjs) |
| Project and worktree session scopes | **Implemented**. The workspace remembers each folder's tab order and active session, while independent worktrees can keep active turns and drafts. | [Multi-session tests](../packages/desktop/test/multi-session.test.mjs), [tab scope tests](../packages/desktop/test/new-tab-scope.test.mjs) |
| Local project browser and review comments | **Implemented**. Browse the selected project, preview artifacts, inspect turn-specific diffs and attach selected text to a draft. | [Project file tests](../tests/src/project-files.test.ts), [project preview tests](../packages/desktop/test/project-file-preview.test.mjs), [workbench smoke](../packages/desktop/test/workbench-package-smoke.mjs) |
| Session continuity across clients | **Implemented**. Terminal and graphical clients use the same local store. Active turns can be observed and saved history can be resumed. | [Observation tests](../tests/src/session-observation.test.ts), [installed package smoke](../packages/desktop/test/package-smoke.mjs) |
| TypeScript SDK, JSONL RPC and ACP | **Extension**. Published ESM SDK with declarations, JSONL server and ACP v1 stdio entrypoint. ACP protocol and server fixtures exist. | [SDK tests](../tests/src/u5-sdk-cli.test.ts), [RPC controller](../packages/sdk/src/rpc.ts), [ACP protocol tests](../tests/src/acp-protocol.test.ts), [ACP server tests](../tests/src/acp-server.test.ts) |
| Distribution | **Extension**. npm package with no required runtime dependencies. Optional prebuilt PTY for web terminals. The desktop bundles its own runtime. | [npm package](https://www.npmjs.com/package/freehandts), [npm release verification](https://github.com/dancvv/freehand-ts/actions/runs/47772968356), [desktop packages](https://github.com/dancvv/freehand-ts/releases/tag/v0.1.5) |
| Update discovery | **Implemented with differences**. CLI update handles supported global JS package managers. The unsigned desktop previews link to available release assets for manual installation. | [CLI update tests](../tests/src/update.test.ts), [desktop update tests](../packages/desktop/test/updates.test.mjs), [packaging guide](../packages/desktop/PACKAGING.md) |

## Platform support

Upstream's pinned [desktop documentation](https://github.com/microsoft/FreeHand/blob/a60d2bf0c0f1d26d81b2767942be0ee86b394fa9/desktop/README.md) lists macOS and Linux desktop builds, with native Windows planned. FreeHandTS v0.1.5 publishes the following assets. Each row passed the matching native [Desktop packages workflow](https://github.com/dancvv/freehand-ts/actions/runs/47772752107) on the release commit, including extraction or installation, launch, workbench smoke, terminal handoff and snapshot/live replay checks.

| Platform | Released installer | Native CI runner | Considerations |
| --- | --- | --- | --- |
| macOS Apple Silicon | [ARM64 DMG](https://github.com/dancvv/freehand-ts/releases/download/v0.1.5/freehandts-0.1.5-darwin-arm64.dmg) | `macos-15` | Preview package without Developer ID signing or notarization. |
| macOS Intel | [x64 DMG](https://github.com/dancvv/freehand-ts/releases/download/v0.1.5/freehandts-0.1.5-darwin-x64.dmg) | `macos-15-intel` | Same signing limitations. |
| Windows | [x64 ZIP](https://github.com/dancvv/freehand-ts/releases/download/v0.1.5/freehandts-0.1.5-win32-x64.zip) | `windows-2022` | Extract the entire archive. Install Git for Windows for Host Bash. |
| Linux | [x64 DEB](https://github.com/dancvv/freehand-ts/releases/download/v0.1.5/freehandts-0.1.5-linux-x64.deb) | `ubuntu-24.04` | Tested on Ubuntu. Other distributions require separate validation. |

The [publishing workflow](https://github.com/dancvv/freehand-ts/actions/runs/47794987132) matched the tag to successful runtime and desktop builds, checked archive hashes and published the four packages with their checksums.

## Intentional differences and limits

- FreeHandTS uses its own settings, credentials and transcript directory, `~/.freehandts`, and its own environment variable prefix (`FREEHANDTS_`). Existing upstream session directories are separate.
- Host Bash is the default execution mode across new and existing sessions (matching upstream). FreeHandTS additionally offers optional OS (`native`: macOS Seatbelt / Linux Bubblewrap) and `docker` isolation modes when explicitly configured. Folder trust is scoped per working tree root just like upstream.
- Across terminal, browser and desktop clients, `Enter` during a running turn steers the active turn (matching upstream), while `⌘/Ctrl+Enter` queues a follow-up for the next turn.
- Client workbench extensions preserved on top of the upstream-aligned runtime: multi-project/worktree tabs, built-in PTY terminal, Git/diff/artifact/PDF previews, short-lived media tickets, native Windows support, TypeScript ESM SDK, JSONL RPC, `sessions follow`, and native Gemini provider.
- The Desktop app runs sessions in-process (hiding to background on window close) rather than wrapping a separate `freehand web --background` daemon; quitting the app stops active tasks after confirmation.
- The fixed reference test explicitly checks two wire/configuration differences: when switching away from an existing provider, FreeHandTS omits the old connection ID, and the Responses `prompt_cache_key` uses the UUID-form session identifier.
- Optional GitHub Copilot SDK (`@microsoft/copilot-sdk` 2.x >= 2.0.8) and standalone Harbor benchmark adapter (`integrations/harbor`, aligned with official fixed benchmark pricing and non-zero artifact preservation) are included.
- Upstream has more Linux desktop package formats at this baseline. The published FreeHandTS release contains the four installers in the table. Linux ARM64 desktop and Windows ARM64 desktop are outside that native release matrix.
- Provider account entitlements, model catalogs, prices and production endpoints may change independently. The tests use deterministic local fixtures and do not establish provider-side availability, production billing or comparative model quality.

## Reproduce the evidence

Install Node.js 22.12 or later, Python 3 and Git. From a parent directory of your choosing, use the tagged TS source and the pinned upstream checkout:

```sh
git clone --branch v0.1.5 https://github.com/dancvv/freehand-ts.git
git clone https://github.com/microsoft/FreeHand.git
cd FreeHand && git checkout a60d2bf0c0f1d26d81b2767942be0ee86b394fa9
cd ../freehand-ts
npm ci
npm run check:reference -- ../FreeHand
npm run check:invariants
```

The reference runner reads the pinned upstream Git objects, builds the tagged TS implementation, and compares local loopback requests and outcomes. It needs no live model account or API key.

On 2026-12-09, these checks passed again on macOS (Node.js 26.13.1, Python 3.9.6) from an isolated archive of v0.1.5:

```text
Matched FreeHand a60d2bf0c0f1: 5 model requests, User-Agent, native transcript,
tool outputs, usage, final result, trusted/untrusted first-message context,
all three entry prompts and configs, service presets, context windows,
TRASHED_AT, service_tier config/model-switching/provider parity,
Chat image normalization/rollback parity, and an Anthropic attachment request.
invariants ok
```

The public [runtime CI result](https://github.com/dancvv/freehand-ts/actions/runs/47772968434) for the same tag also passed type checks, runtime tests, desktop unit tests, packed-license checks and the pinned reference comparison on Node.js 24. The [native desktop CI result](https://github.com/dancvv/freehand-ts/actions/runs/47772752107) records all four platform jobs.

The original paper's reported scores, latency and costs belong to its upstream experimental setup. FreeHandTS does not claim those numbers as its own measured benchmark results.
