# 开发指南

[English](development.md) | 中文

搭建教程引导新贡献者从全新克隆完成首次构建与测试。贡献者参考说明构建产物约束、4 层测试矩阵、新增内置后端步骤以及插件分发方式。

## 搭建教程

### 前置条件

- Node.js `>= 22.0.0`
- `pnpm`（推荐 v10+；也可通过 `npx pnpm@10` 运行）
- 可选：本机安装 DeepSeek Harness（`dsh >= 0.3.0-rc.1`），用于运行 Layer 3 隔离集成测试或本地 profile 链接调试

### 首次构建与校验

```sh
git clone https://github.com/GafaiZheung/dsh-acp-adapter.git
cd dsh-acp-adapter
pnpm install
pnpm run typecheck
pnpm run build
pnpm run verify:bundle
pnpm test
```

`pnpm install` 会执行 `prepare` 生命周期脚本（`node scripts/setup.mjs prepare`），自动构建并校验 `index.js` 与 `client.js`。`pnpm run typecheck && pnpm test` 正常通过即表示开发环境就绪。

## 贡献者参考

### 构建产物与 Bundle 约束

`index.js` 和 `client.js` 由 `esbuild` 生成，不纳入 Git 跟踪：

| 产物 | 入口 | 格式 | 强制校验项（`scripts/setup.mjs verify-bundle`） |
|---|---|---|---|
| `index.js` | `src/index.ts` | Node 22 ESM | 禁止引入 `@agentclientprotocol/sdk`；外部裸导入仅允许 `@deepseek-ai/*` 与 `node:*`，且每个运行时 `@deepseek-ai/*` 导入都必须在 `package.json#peerDependencies` 中声明。 |
| `client.js` | `src/client/index.ts` | Browser IIFE（ES2022） | 必须通过 `window.__ModuleLoader__` 注册并消费宿主 `react`，禁止打包 React/ReactDOM，且 UTF-8 体积小于 200 KB。 |

如果 DSH profile 以 `link:` 方式挂载本仓库，每次修改 `src/` 后都必须重新执行 `pnpm run build` 并重启 DSH。

### 测试矩阵

| 层级 | 命令 | 覆盖范围 | 外部依赖 |
|---|---|---|---|
| Layer 1 — ACP 与 Host 单测 | `pnpm run test:unit` | `test/acp-unit/` 与 `test/dsh-unit/`（客户端核心、normalizer、配置、绑定、存储、worktree、标题同步、选项持久化） | 无 |
| Layer 1 — Client 单测 | `pnpm run test:client` | `test/client-unit/`（客户端插件、Composer、状态条、头部胶囊、工具视图、`en`/`zh` 词条一致性、`meta.detail` 文件校验） | 无 |
| Layer 2 — ACP 契约测试 | `pnpm run test:contract` | `test/acp-contract/`（真实 stdio 管道驱动 `StdioAcpClient` × `test/fake-acp.mjs`、无孤儿进程断言、`@agentclientprotocol/sdk` `schema.json` 出站校验） | 无 |
| 全部 Vitest 套件 | `pnpm test` | 同时运行 Layer 1 + Layer 2 | 无 |
| Layer 3 — 隔离 DSH Host | `pnpm run test:layer3` | `test/integration/layer3.mjs` 在临时 `DSH_HOME` 中加载本插件与 headless 组合及 fake ACP 后端（不改动 `~/.dsh`） | 本机 `dsh` CLI |
| Layer 4 — 真实 CLI Smoke | `npx tsx test/acp-smoke/probe.mjs <backend>` / `npx tsx test/acp-smoke/smoke.mjs [backend...]` | 针对真实 ACP CLI（`codex`、`claude-code`、`antigravity`、`opencode`、`dsh-acp`、`hermes`）的手动探活与端到端 smoke | 需已安装后端 CLI 与凭据；可能消耗真实 token |

运行 Layer 4 探针时，可通过 `ACP_SMOKE_CODEX_BIN`、`ACP_SMOKE_CLAUDE_BIN`、`ACP_SMOKE_AGY_BIN`、`ACP_SMOKE_OPENCODE_BIN`、`ACP_SMOKE_DSH_BIN`、`ACP_SMOKE_HERMES_BIN` 覆盖二进制路径。请勿提交生成的 `test/acp-smoke/results-*.json`（已列入 `.gitignore`）。

### 新增内置后端

内置后端统一通过 `src/backends/` 下的 SPI 接入，避免厂商差异散落到 `src/acp/` 或 `src/bridge.ts`：

1. 新建 `src/backends/builtins/<id>.ts`，导出 `<name>Descriptor`（`BackendDescriptor`）与 `<name>Dialect`（`BackendDialect`），填写 `setup`（`install`、`login`、`env`、`verify`、`docs`、`note`）以及必要的 `probeCandidates`、`companionFieldRule`、`normalizeSessionOptions`、`classifyError`、`extractQuotaFromUsageMeta`、`probeQuota` 或 `quirks`。
2. 在 `src/backends/builtins/index.ts` 导出并注册该 descriptor 与 dialect。
3. 如需新图标键，在 `src/client/assets/provider-icons.json` 补充浅色与深色 SVG，并在 `src/acp/presets.ts` 更新 `ICON_KEYS`。
4. 更新 `scripts/setup.mjs` 中的 `BUILTINS`，使 `pnpm run doctor` 支持检查该 CLI。
5. 在 `test/dsh-unit/`（配置解析与方言行为）和 `test/client-unit/`（图标渲染）补充单测。
6. 同步更新 [docs/backend-setup.md](backend-setup.md)、[docs/backend-setup.zh.md](backend-setup.zh.md)、[README.md](../README.md) 与 [README.zh.md](../README.zh.md)。

修改既有内置后端的 `label` 或 `icon` 时，必须递增 `src/projections.ts` 中的 `ACP_PROJECTION_STATE_VERSION`，以刷新已持久化的侧边栏摘要。

### 本地安装与分发

本仓库通过 `scripts/setup.mjs` 与 `package.json` 支持四种 DSH 组合包安装方式：

1. **已发布的 npm 包（`dsh-acp-adapter`，在 DSH 中启用 `update: 'registry'` 更新检测）**：
   ```sh
   dsh plugin --profile <profile> add dsh-acp-adapter
   ```
2. **源码开发链接（`link:`）**：
   ```sh
   pnpm run setup -- install --profile desktop --mode link
   # 或直接调用 DSH CLI：
   dsh plugin --profile <profile> add /absolute/path/to/dsh-acp-adapter
   ```
3. **离线预构建压缩包（`.tgz`，安装时无需构建脚本授权）**：
   ```sh
   pnpm run setup -- pack --out .dist
   dsh plugin --profile <profile> add ./.dist/dsh-acp-adapter-0.2.1.tgz
   ```
   `prepack` 会在打包前依次执行 `typecheck`、`build` 与 `verify:bundle`，仅打包 `package.json#files` 中声明的产物。
4. **直接从 GitHub 安装（`github:`）**：
   ```sh
   dsh plugin --profile <profile> add github:GafaiZheung/dsh-acp-adapter
   ```
   Git 安装拉取的是源码而非预构建产物，因此 `package.json` 提供了 `"prepare": "node scripts/setup.mjs prepare"`。在 pnpm ≥ 10 环境下，用户需按 `dsh` 提示在目标 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 中授权该包的构建脚本。

### 发版流程与 DSH 更新检测

DSH 插件管理器（`@deepseek-ai/dsh-plugin-manager`）仅对从 npm 注册表按自身包名（`dsh-acp-adapter`）安装、且版本号为正式版 SemVer 的组合包开启注册表更新检测（`update: 'registry'`）；`link:`、离线 `.tgz` 与未锁定 commit 的 Git 分支安装均不触发应用内更新提示，带 `-rc.1` / `-beta.1` 的预发布版本默认折叠在**显示预发布版本**开关后。

#### GitHub Actions 一次性鉴权配置

`.github/workflows/release.yml` 原生同时支持两种 npm 发布鉴权模式：

- **方式 A —— npm Trusted Publishing（OIDC，推荐，免长期 Token）**：在 npmjs.com 的 `dsh-acp-adapter` 包设置（Trusted Publisher）中绑定 GitHub Owner `GafaiZheung`、仓库 `dsh-acp-adapter` 与工作流文件名 `release.yml`（首次建包如尚未存在包名，可先用方式 B 发布首版后再切至 OIDC 并删除 Token）。无需配置 `NPM_TOKEN`，工作流会自动使用 npm v11 + `--provenance` 完成签名发布。
- **方式 B —— 仓库 Secret `NPM_TOKEN`**：在 npmjs.com 创建具备 `dsh-acp-adapter` 读写发布权限（勾选自动化免 2FA）的 Granular Access Token，存入 GitHub 仓库 **Settings → Secrets and variables → Actions** 的 `NPM_TOKEN` Secret。

#### 标准发版步骤

1. 将 `package.json` 中的 `"version"` 更新为目标正式版 SemVer（如 `0.2.1`）。
2. 在本地重新生成根目录 Format 1 插件市场索引并执行发版预检：
   ```sh
   pnpm run build
   pnpm run release:index
   pnpm run release:check -- --tag v0.2.1
   pnpm test
   ```
3. 提交 `package.json` 与 `index.json`，打上对应 `v*` 标签并推送：
   ```sh
   git add package.json index.json
   git commit -m "chore(release): v0.2.1"
   git tag v0.2.1
   git push origin main --tags
   ```
4. GitHub Actions `.github/workflows/release.yml` 会自动校验标签与 `package.json` 版本一致、将 `dsh-acp-adapter` 发布至 npm 官方源（`registry.npmmirror.com` 自动同步）、合并历史版本并将 `index.json` 推送至 `market-index` 分支（`https://raw.githubusercontent.com/GafaiZheung/dsh-acp-adapter/market-index/index.json`），同时创建附带 `.tgz` 与 `index.json` 的 GitHub Release。
