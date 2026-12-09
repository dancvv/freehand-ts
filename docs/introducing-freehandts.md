# Introducing FreeHandTS v0.1.5: FreeHand in TypeScript, with native Windows and a Node SDK

**Disclosure:** FreeHandTS ([`dancvv/freehand-ts`](https://github.com/dancvv/freehand-ts)) is an unofficial, community-maintained MIT TypeScript port of [Microsoft FreeHand](https://github.com/microsoft/FreeHand). Microsoft maintains the original Python project. FreeHandTS is independently maintained.

The pinned upstream release already ships a terminal UI, local web workspace, macOS/Linux desktop preview app, and ACP v1 server. FreeHandTS exists for developers who want the same minimal harness — ~200-word descriptive prompt, single `bash` tool, model-editable native `transcript.json`, and per-turn token/cost meter — in two practical uses of its design:

- **Native Windows x64 today.** Use the npm CLI (`fht`) or [portable Windows desktop ZIP](https://github.com/dancvv/freehand-ts/releases/latest). Windows Host Bash uses Git for Windows, which the published Windows package smoke verifies.
- **Embeddable TypeScript/Node.js runtime:** A zero-required-dependency Node.js (`>= 22.12.0`) package exporting a typed ESM SDK (`FreehandSession`), alongside TUI, local web workspace, desktop app, ACP v1 stdio, and JSONL RPC entrypoints.

All state lives under `~/.freehandts` (`FREEHANDTS_HOME`), so you can test it alongside an existing `~/.freehand` installation.

## A small example of the workspace

In this recorded example, the cart helper is edited to handle empty input and a regression test is added. The UI shows both changed files beside the conversation. The packaged application ran the shell commands and both tests passed, using synthetic projects and a deterministic local model fixture.

![FreeHandTS v0.1.5 displaying an actual turn diff in an isolated sample project](assets/workbench.webp)

[Watch the short workflow](assets/demo.webp) · [Terminal capture](assets/terminal.webp) · [Demo provenance](assets/README.md) · [Download the desktop build](https://github.com/dancvv/freehand-ts/releases/latest).

## Compatibility boundary and verification

Parity is pinned to [Microsoft FreeHand `a60d2bf0`](https://github.com/microsoft/FreeHand/tree/a60d2bf0c0f1d26d81b2767942be0ee86b394fa9) so the comparison is reproducible. For `v0.1.5` (`82fa401`), two public CI runs verify the current baseline:

- [Runtime and clients CI](https://github.com/dancvv/freehand-ts/actions/runs/47772968434): typechecks, SHA-256 prompt/schema invariants, zero-dependency `@freehandts/core` checks, unit tests, and deterministic loopback replay comparing outbound requests against `microsoft/FreeHand@a60d2bf0`.
- [Four-platform desktop package CI](https://github.com/dancvv/freehand-ts/actions/runs/47772752107): builds, installs, and smoke-tests macOS arm64, macOS x64, Ubuntu x64, and Windows x64 (Git Bash).

Feature-level evidence, intentional differences (such as turn-preserving rollback on rejected transcript edits, between-turn config reload, and queue-first GUI input), and known limits are tracked in [`docs/compatibility.md`](https://github.com/dancvv/freehand-ts/blob/main/docs/compatibility.md).

Fixture demos and loopback replay checks cover selected runtime behavior. The performance results in the [Freehand paper](https://arxiv.org/abs/2612.02442) belong to the upstream evaluation. Our desktop installers are early unsigned preview builds with published SHA-256 checksums.

## Quick Tryout

> **Execution permissions:** Fresh installs default to **Host Bash**, meaning commands executed by the model run with your user account's permissions. Start in a trusted project directory, review output carefully, and isolate untrusted repositories appropriately (optional execution modes are available, but treat Host Bash as full local user access).

Install globally (Node.js `>= 22.12.0` and Git; Git for Windows on Windows). Run these commands from a trusted project:

```sh
npm install -g freehandts
fht --version
fht login
fht
```

To embed the runtime directly in a TypeScript or Node.js project (`npm install freehandts`, plus `npm install -D @types/node` for TypeScript):

```ts
import { FreehandSession } from "freehandts";

const session = FreehandSession.open({ cwd: process.cwd() });

for await (const event of session.submitStream("Run the unit tests and summarize failures")) {
	if (event.type === "text_delta") {
		process.stdout.write(event.delta);
	}
}
```

## Looking for Early Community Feedback

FreeHandTS is still very early (`v0.1.5`). If you try it on Windows x64, integrate `FreehandSession` into a Node/TS tool, or hit a discrepancy against `a60d2bf0`, please reply here or open an issue with a **minimal, sanitized reproduction** (OS, Node version, exact command, and trimmed logs with no API keys or private paths).

---

## 简体中文摘要（双语入口）

**FreeHandTS (`v0.1.5`)** 是 [Microsoft FreeHand](https://github.com/microsoft/FreeHand) 的非官方社区 MIT TypeScript 移植版（由社区独立维护），以固定上游版本作为兼容基线 `a60d2bf0`。上游 Python 版已经提供 TUI、Web、macOS/Linux 桌面端与 ACP；FreeHandTS 重点补齐**原生 Windows x64（CLI 与便携桌面包，CI 已通过 Git Bash 冒烟测试）**以及**零必选运行时依赖的 Node.js (`>= 22.12`) ESM SDK (`FreehandSession`)**，并使用独立的 `~/.freehandts` 状态目录，与官方 `~/.freehand` 分开存储。

请注意：新安装默认使用 **Host Bash**，模型执行的命令具备当前系统用户权限，请仅在可信项目目录试用，并对不可信代码做好隔离；同时，仓库中的 fixture 演示与回放测试覆盖特定的协议和运行时行为，论文基准成绩属于上游评测。完整兼容边界见 [`docs/compatibility.md`](https://github.com/dancvv/freehand-ts/blob/main/docs/compatibility.md)，中文文档见 [`README.zh-CN.md`](https://github.com/dancvv/freehand-ts/blob/main/README.zh-CN.md)。欢迎分享最小化、已脱敏的复现步骤与使用反馈。
