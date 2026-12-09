# Contributing to FreeHandTS

Contributions and thoughtful feedback are welcome. FreeHandTS is an independent community-maintained TypeScript implementation of the FreeHand harness, released under MIT.

## Start here

- [Discussions](https://github.com/dancvv/freehand-ts/discussions) — setup questions, experiments, use cases and design ideas.
- [Issues](https://github.com/dancvv/freehand-ts/issues) — reproducible bugs and concrete feature requests.
- [Compatibility notes](docs/compatibility.md) — pinned upstream baseline, known differences and verification evidence.

For a bug, include the FreeHandTS version (`fht --version`), OS and architecture, interface (TUI, web, desktop, ACP or SDK), provider and model name, expected and observed behavior, and small reproduction steps. Redact API keys, credentials, real prompts, personal paths and project contents before attaching logs or screenshots.

## Develop locally

Use Node.js 22.12 or newer, npm and Git. From the repository root:

```sh
npm ci
npm run check
npm test
npm run test:desktop
```

For a runtime change, also run the [upstream comparison](docs/compatibility.md). The replay uses a local fixture and does not require paid API access. For an interface change, exercise the relevant client in a temporary project and include a screenshot or short recording for visible changes. The [desktop guide](packages/desktop/README.md) explains the interaction flows and package checks.

## Design and pull requests

- Keep the model-facing harness close to its pinned upstream behavior: one Bash tool, the upstream prompt, a provider-native editable transcript and the per-turn meter.
- Prefer changes to the shell (desktop, TUI, web or SDK) when improving how people use the harness. Document intentional runtime differences and their reasoning.
- Include a reproducible check for any behavior change. Keep unrelated changes out of the pull request.
- Retain upstream and third-party attribution. Include the license and source of any new asset or code.
- For security-sensitive reports that could expose user data, use the repository's private reporting channel if available, or contact maintainers privately.

By submitting a contribution, you agree that it may be distributed under the project's [MIT license](LICENSE).

## 中文

欢迎在 [Discussions](https://github.com/dancvv/freehand-ts/discussions) 交流使用经验、提出设计建议，在 [Issues](https://github.com/dancvv/freehand-ts/issues) 提交可复现的问题。请附上版本、系统、使用端、模型以及复现步骤，并脱敏。修改前先查看[兼容性说明](docs/compatibility.md)，提交 PR 时说明改动范围、验收结果及与上游的有意差异。欢迎文档、使用案例、跨平台测试和外壳交互方面的贡献。
