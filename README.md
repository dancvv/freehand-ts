<p align="center">
  <img src="packages/desktop/assets/app-mark.png" width="64" height="64" alt="FreeHandTS app mark">
</p>

<h1 align="center">FreeHandTS</h1>

<p align="center"><strong>A TypeScript-native agent harness with a cross-platform developer workspace.</strong></p>

<p align="center">One Bash tool, a minimal system prompt, model-managed context and per-turn usage. Use the same runtime from your terminal, browser, desktop app, editor integration or TypeScript code.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/freehandts"><img src="https://img.shields.io/npm/v/freehandts" alt="npm version"></a>
  <a href="https://github.com/dancvv/freehand-ts/releases/latest"><img src="https://img.shields.io/github/v/release/dancvv/freehand-ts" alt="Latest desktop release"></a>
  <a href="https://github.com/dancvv/freehand-ts/actions/workflows/verify.yml"><img src="https://github.com/dancvv/freehand-ts/actions/workflows/verify.yml/badge.svg" alt="Runtime and clients CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a> · <a href="#quick-start">Quick start</a> · <a href="docs/compatibility.md">Compatibility</a> · <a href="https://github.com/dancvv/freehand-ts/discussions">Discussions</a> · <a href="CONTRIBUTING.md">Contribute</a>
</p>

<p align="center">
  <code>npm install -g freehandts</code> · <strong><a href="https://github.com/dancvv/freehand-ts/releases/latest">Download desktop</a></strong>
</p>

FreeHandTS is an independent, community-maintained TypeScript port of [Microsoft FreeHand](https://github.com/microsoft/FreeHand), the research harness described in [*Freehand: The Bitter Lesson Comes to Agent Harnesses*](https://arxiv.org/abs/2612.02442). The runtime follows the upstream minimal model interface. The workspace adds tools for people to organize, inspect and continue agent work. Microsoft maintains the original project and does not sponsor or endorse this port.

![FreeHandTS desktop workspace with project sessions, conversation and review controls](docs/assets/workbench.webp)

*FreeHandTS desktop, captured with an isolated sample project and a local fixture model provider.*

[Watch the 7.5-second workflow](docs/assets/demo.webp) · [Demo details](docs/assets/README.md) · [Technical introduction](docs/introducing-freehandts.md).

## Why FreeHandTS?

- **Native Windows, with real release checks.** Use the npm CLI or portable Windows x64 desktop app with Git Bash. The pinned upstream release lists native Windows support as planned; FreeHandTS also ships both macOS architectures and a Linux x64 DEB.
- **The FreeHand approach in TypeScript.** One Bash tool, a roughly 200-word upstream system prompt, provider-native editable context and per-turn token/cost monitoring. The model decides how to work.
- **A workspace built around projects and sessions.** Organize conversations by folder, switch tabs while other tasks continue, quote earlier messages, queue follow-ups, review changes and use Git or a local terminal.
- **Choose your client.** Start in the terminal, continue a session in the local browser workspace or desktop app, or integrate with an editor through ACP.
- **Use it as a library.** The npm package exposes the ESM SDK, a native ACP v1 stdio server and JSONL RPC. The Node.js runtime has zero required third-party runtime dependencies, with optional prebuilt PTY support for the web workspace.
- **Choose your execution environment.** Fresh installs use Host Bash. macOS Seatbelt, Linux Bubblewrap and Docker are available as optional execution modes.

## Quick start

### Install

Requires Node.js 22.12 or later and Git. Windows users also need Git for Windows for Host Bash, or a configured Docker environment.

```sh
npm install -g freehandts
fht --version
```

The short command `fht` and full command `freehandts` are equivalent. You can also [download the packaged desktop app](#desktop-downloads), which includes its own runtime and terminal launcher.

### Connect a model

Choose one connection. Complete the interactive sign-in or key entry in your terminal.

```sh
# ChatGPT sign-in, subject to account access and plan permissions
fht login

# Or save an API key and make this provider the default for new sessions
fht login openai --default
# Alternatives: fht login anthropic --default
#               fht login gemini-native --default
```

FreeHandTS supports OpenAI Responses, Anthropic Messages, native Gemini and OpenAI-compatible Chat Completions. You can select a model available to your account with `/model` in the TUI or the desktop model picker. For a custom endpoint, use desktop **Settings** or the CLI options documented in the [reference](docs/reference.md).

The upstream research recommends capable frontier models for this minimal harness. Model performance, pricing, availability and sign-in access depend on your provider and account. The paper's benchmark results are for the original FreeHand, and FreeHandTS has not independently reproduced those benchmark scores.

### Start your first session

**Execution and trust:** Host Bash runs commands with your user account's permissions and is the default for new installations. Choose trusted projects, inspect shell output, and use an appropriate isolated execution environment for untrusted files or tasks. Keep the local web workspace bound to loopback unless you have explicitly designed a suitable access-control boundary. See the [desktop guide](packages/desktop/README.md) and [runtime reference](docs/reference.md).

Open a local project you trust, start the agent and ask a small question about the repository.

```sh
cd path/to/your/project
fht
```

For example, enter:

> Explain how this project runs its tests. Summarize the relevant files without changing them.

Use `/model` to choose your model if needed. Use `/help` to explore commands and `Esc` or `Ctrl+C` to stop a running turn. Provider API requests may incur costs.

![FreeHandTS interactive terminal showing a sample conversation](docs/assets/terminal.webp)

*Interactive terminal demonstration captured against a local fixture provider.*

Continue or view the session whenever you need it.

```sh
fht -c                              # Continue the latest session in this folder
fht web                             # Open the local browser workspace
fht -p "Explain this project's tests" # Run a task headlessly
```

All FreeHandTS clients use `~/.freehandts` by default. Sessions and credentials are stored separately from the upstream Python application. Use `FREEHANDTS_HOME` to choose a separate FreeHandTS state directory.

## Desktop downloads

[**See the latest release and checksums**](https://github.com/dancvv/freehand-ts/releases/latest). Version 0.1.5 desktop packages bundle the Electron runtime and terminal client.

| Platform | v0.1.5 installer |
| :--- | :--- |
| macOS Apple silicon | [Download DMG](https://github.com/dancvv/freehand-ts/releases/download/v0.1.5/freehandts-0.1.5-darwin-arm64.dmg) |
| macOS Intel | [Download DMG](https://github.com/dancvv/freehand-ts/releases/download/v0.1.5/freehandts-0.1.5-darwin-x64.dmg) |
| Windows x64 | [Download ZIP](https://github.com/dancvv/freehand-ts/releases/download/v0.1.5/freehandts-0.1.5-win32-x64.zip) |
| Debian / Ubuntu x64 | [Download DEB](https://github.com/dancvv/freehand-ts/releases/download/v0.1.5/freehandts-0.1.5-linux-x64.deb) |

Open the app and choose your provider, endpoint and model in **Settings**. Open a project folder, then create a session. The **Changes**, **Files**, **Tools** and **Actions** controls make code changes and session details accessible beside the conversation.

These preview builds have no publisher signature or macOS notarization. Verify the published SHA256 before installation and follow the [platform-specific install instructions](packages/desktop/PACKAGING.md). Windows Host Bash requires Git for Windows.

## Integrate with your tools

| Interface | Entry point |
| :--- | :--- |
| Interactive TUI | `fht` |
| Headless / structured events | `fht -p "Summarize the test configuration" --json` |
| Local browser workspace | `fht web` |
| Desktop workspace | [GitHub Releases](https://github.com/dancvv/freehand-ts/releases/latest) |
| Agent Client Protocol (stdio) | `fht acp` |
| JSONL RPC (stdio) | `fht --rpc` |
| JavaScript / TypeScript SDK | [`FreehandSession`](docs/reference.md#sdk-usage) |
| Harbor benchmark adapter (optional, host-only Python) | [`freehandts_harbor:FreehandTSAgent`](integrations/harbor/README.md) |

Update an npm installation with `fht update`, or use `fht update --check` to check the available version. Desktop users can choose **Help → Check for Updates** (or the app menu on macOS). [Update behavior and configuration](docs/reference.md#updating).

## Upstream compatibility

The compatibility baseline is [Microsoft FreeHand at `a60d2bf0`](https://github.com/microsoft/FreeHand/tree/a60d2bf0c0f1d26d81b2767942be0ee86b394fa9). TypeScript tests cover the upstream prompt/tool contract, provider-native requests, context edits, usage and session behavior. FreeHandTS also maintains explicit differences such as its separate home directory, optional sandboxes, between-turn configuration reload and queue-first GUI interaction.

Release v0.1.5 passed its [runtime CI](https://github.com/dancvv/freehand-ts/actions/runs/47772968434), including fixed upstream replay, and its [four-platform installation smoke workflow](https://github.com/dancvv/freehand-ts/actions/runs/47772752107).

See the [compatibility matrix](docs/compatibility.md) for feature-level evidence, differences and verification limits. [Runtime and CLI reference](docs/reference.md) contains the full engineering details.

## Develop & contribute

```sh
git clone https://github.com/dancvv/freehand-ts.git
cd freehand-ts
npm ci
npm run check
npm run build
npm test
```

See [Contributing](CONTRIBUTING.md) for the project scope, verification commands and how to report a problem. Ask questions and share your experience in [GitHub Discussions](https://github.com/dancvv/freehand-ts/discussions). Questions and reproducible feedback help guide the next release. Follow [releases](https://github.com/dancvv/freehand-ts/releases) or star the repository if the project is useful to you.

## Attribution & license

The agent architecture, prompt, Bash interface and model-managed transcript design originate from **“Freehand: The Bitter Lesson Comes to Agent Harnesses”** (2026), by Zezi Zeng, Yuke Zhao, Muzhao Tian, Yifan Yang, Qi Dai, Bei Liu, Kai Qiu, Bohan Zhuang, Jihua Zhu and Chong Luo ([paper](https://arxiv.org/abs/2612.02442) · [upstream citation](https://github.com/microsoft/FreeHand/blob/a60d2bf0c0f1d26d81b2767942be0ee86b394fa9/README.md#citation)). Optional context compaction derives from [pi-mono](https://github.com/badlogic/pi-mono) via FreeHand.

[MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
