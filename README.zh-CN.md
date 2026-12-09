<p align="center">
  <img src="packages/desktop/assets/app-mark.png" width="64" height="64" alt="FreeHandTS 应用标志">
</p>

<h1 align="center">FreeHandTS</h1>

<p align="center"><strong>TypeScript 原生 Agent Harness 与跨平台开发工作台。</strong></p>

<p align="center">一个 Bash 工具、极简系统提示词、模型自主管理上下文、逐轮用量计量。在终端、浏览器、桌面应用、编辑器集成及 TypeScript 代码中使用同一个运行时。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/freehandts"><img src="https://img.shields.io/npm/v/freehandts" alt="npm 版本"></a>
  <a href="https://github.com/dancvv/freehand-ts/releases/latest"><img src="https://img.shields.io/github/v/release/dancvv/freehand-ts" alt="最新桌面发行包"></a>
  <a href="https://github.com/dancvv/freehand-ts/actions/workflows/verify.yml"><img src="https://github.com/dancvv/freehand-ts/actions/workflows/verify.yml/badge.svg" alt="运行时与客户端 CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT 许可证"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> · <a href="#快速上手">快速上手</a> · <a href="docs/compatibility.md">兼容性</a> · <a href="https://github.com/dancvv/freehand-ts/discussions">社区讨论</a> · <a href="CONTRIBUTING.md">参与贡献</a>
</p>

<p align="center">
  <code>npm install -g freehandts</code> · <strong><a href="https://github.com/dancvv/freehand-ts/releases/latest">下载桌面端</a></strong>
</p>

FreeHandTS 是 [Microsoft FreeHand](https://github.com/microsoft/FreeHand) 的独立社区 TypeScript 移植项目。其研究设计来自论文 [*Freehand: The Bitter Lesson Comes to Agent Harnesses*](https://arxiv.org/abs/2612.02442)。运行时遵循上游极简模型接口，工作台提供组织、查看和继续 Agent 任务的交互工具。原 Python 项目由 Microsoft 维护，FreeHandTS 不受 Microsoft 赞助或背书。

![FreeHandTS 桌面工作台，展示按项目组织的会话、对话及审阅控件](docs/assets/workbench.webp)

*真实 FreeHandTS 桌面应用截图，使用隔离示例项目及本地模拟模型服务拍摄。*

[观看 7.5 秒操作演示](docs/assets/demo.webp) · [演示取证说明](docs/assets/README.md) · [项目技术介绍](docs/introducing-freehandts.md)。

## 为什么选择 FreeHandTS？

- **Windows 原生使用，发行包经过实测。** 通过 Git Bash 使用 npm CLI 或 Windows x64 便携桌面应用。固定的上游版本将 Windows 原生支持列为待实现；FreeHandTS 同时提供 macOS 双架构和 Linux x64 DEB 包。
- **TypeScript 原生的 FreeHand 设计。** 保留一个 Bash 工具、约 200 词的上游系统提示、模型原生可编辑上下文及逐轮 token 和费用计量，由模型自行决定任务执行方式。
- **围绕项目和会话组织的工作台。** 按文件夹管理对话，在后台任务继续时切换标签，引用历史消息、追加后续任务、审阅代码变更，也可操作 Git 和本地终端。
- **自由选择使用入口。** 从终端开始任务，再在本地 Web 工作台或桌面应用继续，也可通过 ACP 协议接入编辑器。
- **支持程序化集成。** npm 包提供 ESM SDK、原生 ACP v1 stdio 服务器及 JSONL RPC。Node.js 运行时无必需的第三方运行时依赖，Web 工作台的 PTY 可通过可选预编译组件安装。
- **可选择执行环境。** 全新安装默认使用宿主 Bash，也提供 macOS Seatbelt、Linux Bubblewrap 和 Docker 等可选执行模式。

## 快速上手

### 安装

需要 Node.js 22.12 或以上版本及 Git。Windows 上使用宿主 Bash 还需要安装 Git for Windows，或配置 Docker 环境。

```sh
npm install -g freehandts
fht --version
```

简写命令 `fht` 与完整命令 `freehandts` 等效。也可直接[下载桌面安装包](#桌面端下载)，其中包含运行时及终端启动器。

### 连接模型

根据账号情况选择一种连接方式，在终端完成交互式登录或 API Key 录入。

```sh
# ChatGPT 登录，具体取决于账号访问和套餐权限
fht login

# 或保存 API Key，并将该供应商设为新会话的默认连接
fht login openai --default
# 其他选择：fht login anthropic --default
#          fht login gemini-native --default
```

FreeHandTS 支持 OpenAI Responses、Anthropic Messages、原生 Gemini 和兼容 OpenAI Chat Completions 的接口。请使用 TUI 中的 `/model` 或桌面模型选择器，选择账号实际可用的模型。自定义接口可在桌面 **Settings** 中设置，或使用[参考文档](docs/reference.md)中的命令行参数。

上游论文建议使用能力较强的前沿模型配合极简 Harness。模型效果、定价、可用性与登录权限取决于模型服务商和账号。论文中的基准测试结果来自原版 FreeHand，FreeHandTS 尚未独立复现这些基准分数。

### 开启首个会话

**执行权限与信任：** 全新安装默认使用当前用户权限运行宿主 Bash。请选择信任的项目，查看 Shell 输出，并为不可信文件或任务选择合适的隔离执行环境。本地 Web 工作台请保持回环地址监听，除非已明确设计适合的访问控制边界。详见[桌面指南](packages/desktop/README.md)与[运行时参考](docs/reference.md)。

进入一个你信任的本地项目，启动 Agent，然后先问一个小问题。

```sh
cd path/to/your/project
fht
```

例如输入：

> 解释这个项目如何运行测试，概括涉及的文件，不修改代码。

如需切换模型可输入 `/model`，输入 `/help` 查看可用操作。使用 `Esc` 或 `Ctrl+C` 停止当前任务。模型 API 请求可能产生费用。

![FreeHandTS 交互式 TUI 中的示例对话](docs/assets/terminal.webp)

*真实终端界面，使用本地模拟服务拍摄。*

之后可以继续当前会话，或切换到其他入口。

```sh
fht -c                                  # 继续当前文件夹最近的会话
fht web                                 # 打开本地 Web 工作台
fht -p "解释这个项目的测试配置"           # 无交互运行任务
```

各 FreeHandTS 客户端默认共用 `~/.freehandts`，会话及凭据与上游 Python 应用分开存储。也可通过 `FREEHANDTS_HOME` 指定单独的 FreeHandTS 状态目录。

## 桌面端下载

[**查看最新发行版本和校验值**](https://github.com/dancvv/freehand-ts/releases/latest)。0.1.5 桌面安装包包含 Electron 运行时及终端客户端。

| 平台 | v0.1.5 安装包 |
| :--- | :--- |
| macOS Apple silicon | [下载 DMG](https://github.com/dancvv/freehand-ts/releases/download/v0.1.5/freehandts-0.1.5-darwin-arm64.dmg) |
| macOS Intel | [下载 DMG](https://github.com/dancvv/freehand-ts/releases/download/v0.1.5/freehandts-0.1.5-darwin-x64.dmg) |
| Windows x64 | [下载 ZIP](https://github.com/dancvv/freehand-ts/releases/download/v0.1.5/freehandts-0.1.5-win32-x64.zip) |
| Debian / Ubuntu x64 | [下载 DEB](https://github.com/dancvv/freehand-ts/releases/download/v0.1.5/freehandts-0.1.5-linux-x64.deb) |

打开应用，在 **Settings** 中选择模型服务商、端点及模型。打开项目文件夹并新建会话。对话旁可通过 **Changes**、**Files**、**Tools** 和 **Actions** 查看代码变更、文件、工作台工具及会话操作。

当前预览安装包尚无发行者签名及 macOS 公证。安装前请验证发布的 SHA256，并遵循[各平台安装指南](packages/desktop/PACKAGING.md)。Windows 宿主 Bash 需要 Git for Windows。

## 集成到开发工具

| 接口 | 入口 |
| :--- | :--- |
| 交互式 TUI | `fht` |
| 无交互任务及结构化事件 | `fht -p "概括测试配置" --json` |
| 本地 Web 工作台 | `fht web` |
| 桌面工作台 | [GitHub Releases](https://github.com/dancvv/freehand-ts/releases/latest) |
| Agent Client Protocol (stdio) | `fht acp` |
| JSONL RPC (stdio) | `fht --rpc` |
| JavaScript / TypeScript SDK | [`FreehandSession`](docs/reference.md#sdk-usage) |

通过 `fht update` 更新 npm 安装，或使用 `fht update --check` 检查版本。桌面端可在 **Help → Check for Updates**（macOS 应用菜单）中查找更新。[更新行为与配置](docs/reference.md#updating)。

## 与官方上游的兼容性

本项目的兼容性基线是 [Microsoft FreeHand `a60d2bf0`](https://github.com/microsoft/FreeHand/tree/a60d2bf0c0f1d26d81b2767942be0ee86b394fa9)。TypeScript 测试覆盖上游提示词与工具接口、供应商原生请求、上下文编辑、用量和会话行为。FreeHandTS 也保留明确的工程差异，包括独立的数据目录、可选沙箱、轮次之间重载配置，以及 GUI 默认将追加消息排入下一轮。

v0.1.5 已通过[运行时 CI](https://github.com/dancvv/freehand-ts/actions/runs/47772968434)，包括固定上游回放，并通过[四平台安装冒烟测试](https://github.com/dancvv/freehand-ts/actions/runs/47772752107)。

[兼容性明细](docs/compatibility.md)记录各功能的验证证据、差异与测试范围；[运行时和 CLI 参考文档](docs/reference.md)提供完整工程细节。

## 开发与贡献

```sh
git clone https://github.com/dancvv/freehand-ts.git
cd freehand-ts
npm ci
npm run check
npm run build
npm test
```

参阅[贡献指南](CONTRIBUTING.md)了解项目范围、验证命令与问题反馈方式。欢迎在 [GitHub Discussions](https://github.com/dancvv/freehand-ts/discussions) 中提问和分享使用体验。可复现的反馈也有助于确定下一版本的改进方向。如果项目对你有帮助，欢迎关注[版本更新](https://github.com/dancvv/freehand-ts/releases)或给仓库点个 Star。

## 上游归属与许可证

Agent 架构、提示词、Bash 接口及模型自主管理 transcript 设计源自 2026 年论文 **“Freehand: The Bitter Lesson Comes to Agent Harnesses”**。作者为 Zezi Zeng、Yuke Zhao、Muzhao Tian、Yifan Yang、Qi Dai、Bei Liu、Kai Qiu、Bohan Zhuang、Jihua Zhu 和 Chong Luo（[论文](https://arxiv.org/abs/2612.02442) · [上游引用](https://github.com/microsoft/FreeHand/blob/a60d2bf0c0f1d26d81b2767942be0ee86b394fa9/README.md#citation)）。可选上下文压缩能力经 FreeHand 源自 [pi-mono](https://github.com/badlogic/pi-mono)。

[MIT 许可证](LICENSE) · [第三方版权声明](THIRD_PARTY_NOTICES.md)
