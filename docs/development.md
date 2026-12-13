# Development Guide

English | [中文](development.zh.md)

The setup tutorial gets a new contributor from a fresh clone to passing checks. The contributor reference covers build invariants, the 4-layer test suite, adding a built-in backend, and distributing the bundle.

## Setup tutorial

### Prerequisites

- Node.js `>= 22.0.0`
- `pnpm` (v10+ recommended; `npx pnpm@10` also works)
- Optional: a local DeepSeek Harness (`dsh >= 0.3.0-rc.1`) installation for Layer 3 isolated integration tests and local profile linking

### First build and check

```sh
git clone https://github.com/GafaiZheung/dsh-acp-adapter.git
cd dsh-acp-adapter
pnpm install
pnpm run typecheck
pnpm run build
pnpm run verify:bundle
pnpm test
```

`pnpm install` runs the `prepare` lifecycle script (`node scripts/setup.mjs prepare`), which builds `index.js` and `client.js` and verifies both bundles. `pnpm run typecheck && pnpm test` exiting cleanly confirms your setup is ready.

## Contributor reference

### Build artifacts and bundle invariants

`index.js` and `client.js` are git-ignored build outputs produced by `esbuild`:

| Artifact | Entry | Format | Enforced invariants (`scripts/setup.mjs verify-bundle`) |
|---|---|---|---|
| `index.js` | `src/index.ts` | Node 22 ESM | Must not import `@agentclientprotocol/sdk`; bare imports are restricted to `@deepseek-ai/*` and `node:*`, and every runtime `@deepseek-ai/*` import must be declared in `package.json#peerDependencies`. |
| `client.js` | `src/client/index.ts` | Browser IIFE (ES2022) | Must register via `window.__ModuleLoader__` using host `react`, must not bundle React/ReactDOM, and must stay under 200 KB UTF-8. |

Always run `pnpm run build` after modifying `src/` when a DSH profile links this checkout via `link:`.

### Test matrix

| Layer | Command | Scope | External requirements |
|---|---|---|---|
| Layer 1 — ACP & Host unit | `pnpm run test:unit` | `test/acp-unit/` and `test/dsh-unit/` (client core, normalizer, config, bindings, storage, worktree, title sync, option persistence) | None |
| Layer 1 — Client unit | `pnpm run test:client` | `test/client-unit/` (client plugin, composer, status dock, header pill, tool views, `en`/`zh` locale parity, `meta.detail` file check) | None |
| Layer 2 — ACP contract | `pnpm run test:contract` | `test/acp-contract/` (`StdioAcpClient` over real stdio pipes against `test/fake-acp.mjs`, orphan-process checks, outbound validation against `@agentclientprotocol/sdk` `schema.json`) | None |
| All Vitest suites | `pnpm test` | Runs Layer 1 + Layer 2 together | None |
| Layer 3 — Isolated DSH host | `pnpm run test:layer3` | `test/integration/layer3.mjs` mounts this bundle into a throwaway `DSH_HOME` with headless composition and fake ACP backends (never touches `~/.dsh`) | Local `dsh` CLI |
| Layer 4 — Real-CLI smoke | `npx tsx test/acp-smoke/probe.mjs <backend>` / `npx tsx test/acp-smoke/smoke.mjs [backend...]` | Manual live probes against installed ACP CLIs (`codex`, `claude-code`, `antigravity`, `opencode`, `dsh-acp`, `hermes`) | Installed backend CLI and credentials; may consume model tokens |

Override backend binary paths during Layer 4 probes with `ACP_SMOKE_CODEX_BIN`, `ACP_SMOKE_CLAUDE_BIN`, `ACP_SMOKE_AGY_BIN`, `ACP_SMOKE_OPENCODE_BIN`, `ACP_SMOKE_DSH_BIN`, or `ACP_SMOKE_HERMES_BIN`. Never commit generated `test/acp-smoke/results-*.json` files (ignored by `.gitignore`).

### Adding a built-in backend

Built-in backends are defined through the SPI in `src/backends/` so protocol quirks stay out of `src/acp/` and `src/bridge.ts`:

1. Create `src/backends/builtins/<id>.ts` exporting `<name>Descriptor` (`BackendDescriptor`) and `<name>Dialect` (`BackendDialect`), including `setup` metadata (`install`, `login`, `env`, `verify`, `docs`, `note`) and any `probeCandidates`, `companionFieldRule`, `normalizeSessionOptions`, `classifyError`, `extractQuotaFromUsageMeta`, `probeQuota`, or `quirks`.
2. Export and register both in `src/backends/builtins/index.ts`.
3. Add light and dark icon assets in `src/client/assets/provider-icons.json` and update `ICON_KEYS` in `src/acp/presets.ts` if introducing a new icon key.
4. Update `BUILTINS` in `scripts/setup.mjs` so `pnpm run doctor` checks the new CLI.
5. Add unit tests in `test/dsh-unit/` (config resolution, descriptor/dialect behavior) and `test/client-unit/` (icon rendering).
6. Update [docs/backend-setup.md](backend-setup.md), [docs/backend-setup.zh.md](backend-setup.zh.md), [README.md](../README.md), and [README.zh.md](../README.zh.md).

If you change an existing built-in backend's `label` or `icon`, increment `ACP_PROJECTION_STATE_VERSION` in `src/projections.ts` so persisted sidebar summaries invalidate cleanly.

### Local installation and distribution

The repository supports four DSH bundle installation paths via `scripts/setup.mjs` and `package.json`:

1. **Published npm package (`dsh-acp-adapter`, enables `update: 'registry'` in DSH)**:
   ```sh
   dsh plugin --profile <profile> add dsh-acp-adapter
   ```
2. **Developer checkout (`link:`)**:
   ```sh
   pnpm run setup -- install --profile desktop --mode link
   # or directly:
   dsh plugin --profile <profile> add /absolute/path/to/dsh-acp-adapter
   ```
3. **Offline prebuilt tarball (`.tgz`, no build permissions needed on install)**:
   ```sh
   pnpm run setup -- pack --out .dist
   dsh plugin --profile <profile> add ./.dist/dsh-acp-adapter-0.2.1.tgz
   ```
   `prepack` runs `typecheck`, `build`, and `verify:bundle` before packaging the files declared in `package.json#files`.
4. **Direct GitHub install (`github:`)**:
   ```sh
   dsh plugin --profile <profile> add github:GafaiZheung/dsh-acp-adapter
   ```
   Because git installs fetch source without prebuilt outputs, `package.json` defines `"prepare": "node scripts/setup.mjs prepare"`. Under pnpm ≥ 10, users must authorize the package build script in that profile's `pnpm-workspace.yaml` (`allowBuilds`) as instructed by `dsh` when installing from git.

### Releasing and DSH update detection

DSH's plugin manager (`@deepseek-ai/dsh-plugin-manager`) marks a third-party bundle eligible for registry update checks (`update: 'registry'`) only when installed from an npm registry under its own package name (`dsh-acp-adapter`) with a non-prerelease SemVer version; `link:`, `.tgz`, and unpinned Git branch installs are not eligible for in-app update prompts, and prerelease versions (`-rc.1`, `-beta.1`) stay hidden behind **Show prereleases**.

#### One-time GitHub Actions configuration

`.github/workflows/release.yml` supports both npm authentication modes out of the box:

- **Option A — npm Trusted Publishing (OIDC, recommended, no stored token):** After the initial package exists on npmjs.com (or via npm's Trusted Publisher settings for `dsh-acp-adapter`), link GitHub owner `GafaiZheung`, repository `dsh-acp-adapter`, and workflow filename `release.yml`. Leave the `NPM_TOKEN` repository secret unset; the workflow upgrades npm to v11 and publishes with `--provenance`.
- **Option B — `NPM_TOKEN` secret:** Create a Granular Access Token on npmjs.com with Read/Write publish permission for `dsh-acp-adapter` (bypass 2FA for automation enabled) and save it as `NPM_TOKEN` under GitHub repository **Settings → Secrets and variables → Actions**.

#### Cutting a release

1. Update `"version"` in `package.json` to the new stable SemVer version (for example, `0.2.1`).
2. Regenerate the root Format 1 market index and run the release preflight locally:
   ```sh
   pnpm run build
   pnpm run release:index
   pnpm run release:check -- --tag v0.2.1
   pnpm test
   ```
3. Commit `package.json` and `index.json`, create the matching Git tag, and push:
   ```sh
   git add package.json index.json
   git commit -m "chore(release): v0.2.1"
   git tag v0.2.1
   git push origin main --tags
   ```
4. GitHub Actions `.github/workflows/release.yml` verifies the tag against `package.json`, publishes `dsh-acp-adapter` to npm (`registry.npmjs.org`, mirrored automatically by `registry.npmmirror.com`), merges and pushes `index.json` to the `market-index` branch (`https://raw.githubusercontent.com/GafaiZheung/dsh-acp-adapter/market-index/index.json`), and creates the GitHub Release attaching `.tgz` and `index.json`.
