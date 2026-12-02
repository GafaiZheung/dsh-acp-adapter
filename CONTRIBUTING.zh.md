# 参与贡献

[English](CONTRIBUTING.md) | 中文

感谢你参与 `dsh-acp-adapter`（`@local/dsh-acp-bridge`）的建设！欢迎社区提交缺陷报告、新后端适配、文档改进和 Pull Request。

在修改代码或文档之前，请先阅读 [AGENTS.md](AGENTS.md)、[架构文档](docs/architecture.zh.md) 和 [开发指南](docs/development.zh.md)。

## 贡献方式

- **报告问题**：使用 Bug Issue 模板，提供复现步骤、DSH 版本、后端 CLI 版本，以及 `/acp-doctor` 或 `/acp-status` 的脱敏诊断信息。
- **提出功能或新后端建议**：提交 Feature Issue，说明背景、目标 ACP v1 能力及预期的用户可见行为。
- **提交 Pull Request**：修复缺陷、完善后端方言适配、优化原生工具视图或改进文档。
- **补充实机兼容反馈**：帮助验证 macOS、Linux、Windows 或新版 ACP v1 CLI 下的实际表现。

## 开发流程

1. Fork 并克隆仓库，按 [开发指南](docs/development.zh.md) 准备环境（`Node.js >= 22`，运行 `pnpm install`）。
2. 为单个逻辑改动创建独立分支。
3. 同步补充或更新单元测试、契约测试或客户端测试。
4. 保持中英双语文档（`*.md` 与 `*.zh.md`）以及多语言字典（`locale/en.json`、`locale/zh.json`）一致。
5. 提交 PR 前在本地执行完整检查：

```sh
pnpm run typecheck
pnpm run build
pnpm run verify:bundle
pnpm test
```

如果本机安装了 `dsh` 且改动涉及 Host 生命周期、preset、projection、storage 或工具执行，请额外运行：

```sh
pnpm run test:layer3
```

## Pull Request 检查清单

- **改动聚焦**：每个 PR 只解决一个清晰目标，避免把无关重构混入功能或修复中。
- **守住核心不变量**：`index.js` 零 `@agentclientprotocol/sdk` 运行时依赖、`client.js` 不打包 React 且小于 200 KB、不新增自定义 `SessionEvent` 类型、工具审批保持 fail-closed。
- **测试覆盖**：每个 bug 修复都附带回归测试；协议改动同步补充 `test/fake-acp.mjs` 与 `test/acp-contract/` 用例。
- **文档与本地化**：遵循 [docs/AGENTS.md](docs/AGENTS.md)。不要提交开发过程草案、执行计划、个人本机路径或 `test/acp-smoke/results-*.json`。
- **代码格式**：在 `strict: true` 与 `noUncheckedIndexedAccess: true` 下通过编译，所有文本文件以单个换行符结尾（`git diff --check`）。

## 新增内置 ACP 后端

接入新的内置后端时，请参照 [开发指南中的新增内置后端章节](docs/development.zh.md#新增内置后端) 并逐项核对：

1. 新增 `src/backends/builtins/<id>.ts` 导出 `BackendDescriptor` 与 `BackendDialect`，并在 `src/backends/builtins/index.ts` 注册。
2. 如新增图标键，在 `src/client/assets/provider-icons.json` 补充浅色/深色 SVG 图标，并更新 `src/acp/presets.ts` 中的 `ICON_KEYS`。
3. 若修改了已有内置后端的 `label` 或 `icon`，同步递增 `src/projections.ts` 中的 `ACP_PROJECTION_STATE_VERSION`。
4. 在 `test/dsh-unit/` 与 `test/client-unit/` 补充对应测试。
5. 在 [docs/backend-setup.md](docs/backend-setup.md) 与 [docs/backend-setup.zh.md](docs/backend-setup.zh.md) 补充安装、登录、验证和注意事项，并更新 [README.md](README.md) 与 [README.zh.md](README.zh.md) 的支持后端速查表。

## 提交信息规范

请使用简洁的 Conventional Commits 前缀：`feat:`、`fix:`、`docs:`、`refactor:`、`test:`、`chore:`，按需附带作用域（如 `feat(antigravity):`、`fix(client):`）。

## 安全问题报告

请勿在公开 Issue 或 PR 中粘贴 API key、OAuth token 或未脱敏的 CLI 日志。如发现凭据泄露、审批绕过等安全边界问题，请优先通过 GitHub Private Security Advisory 或私信维护者报告。
