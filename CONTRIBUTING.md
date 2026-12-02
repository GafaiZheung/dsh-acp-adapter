# Contributing to ACP Bridge

English | [中文](CONTRIBUTING.zh.md)

Thank you for contributing to `dsh-acp-adapter` (`@local/dsh-acp-bridge`)! Community bug reports, backend integrations, documentation improvements, and pull requests are welcome.

Before editing code or docs, read [AGENTS.md](AGENTS.md), [docs/architecture.md](docs/architecture.md), and [docs/development.md](docs/development.md).

## Ways to contribute

- **Report bugs:** Use the Bug issue template with reproduction steps, DSH version, backend CLI version, and redacted diagnostics from `/acp-doctor` or `/acp-status`.
- **Propose features or new backends:** Open a Feature issue explaining the motivation, target ACP v1 capability, and expected user-visible behavior.
- **Submit pull requests:** Fix bugs, improve backend dialect support, enhance native tool views, or improve documentation.
- **Share real-backend compatibility notes:** Help verify behavior across macOS, Linux, and Windows or new ACP v1 agent CLI releases.

## Development workflow

1. Fork and clone the repository, then follow [docs/development.md](docs/development.md) to install dependencies (`Node.js >= 22`, `pnpm install`).
2. Create a focused branch for a single logical change.
3. Add or update unit, contract, or client tests alongside code changes.
4. Keep English and Chinese documentation pairs (`*.md` and `*.zh.md`) and locale files (`locale/en.json`, `locale/zh.json`) in sync.
5. Run the verification suite locally before opening a PR:

```sh
pnpm run typecheck
pnpm run build
pnpm run verify:bundle
pnpm test
```

If you have `dsh` installed locally and your change touches Host lifecycle, presets, projections, storage, or tool execution, also run:

```sh
pnpm run test:layer3
```

## Pull request checklist

- **Scope:** One cohesive change per PR; avoid mixing unrelated refactors with feature or bug fixes.
- **Invariants preserved:** No `@agentclientprotocol/sdk` imported into runtime `index.js`, no bundled React in `client.js` (under 200 KB), no custom `SessionEvent` types, and fail-closed approval handling.
- **Tests:** Every bug fix includes a regression test; protocol changes add or update cases in `test/fake-acp.mjs` and `test/acp-contract/`.
- **Documentation & i18n:** Follow [docs/AGENTS.md](docs/AGENTS.md). Never commit draft execution plans, personal paths, or `test/acp-smoke/results-*.json` outputs.
- **Formatting:** Files compile under `strict: true` and `noUncheckedIndexedAccess: true`, and end with a single trailing newline (`git diff --check`).

## Adding a new ACP backend

When adding a built-in backend, follow the Backend SPI guide in [docs/development.md](docs/development.md#adding-a-built-in-backend) and verify every checklist item:

1. Create `src/backends/builtins/<id>.ts` exporting a `BackendDescriptor` and `BackendDialect` and register it in `src/backends/builtins/index.ts`.
2. Add light/dark SVG icon assets in `src/client/assets/provider-icons.json` and update `ICON_KEYS` in `src/acp/presets.ts` if introducing a new icon key.
3. Bump `ACP_PROJECTION_STATE_VERSION` in `src/projections.ts` if changing an existing backend's `label` or `icon`.
4. Add unit coverage in `test/dsh-unit/` and `test/client-unit/`.
5. Document installation, login, verification, and known quirks in [docs/backend-setup.md](docs/backend-setup.md) and [docs/backend-setup.zh.md](docs/backend-setup.zh.md), and update the summary table in [README.md](README.md) and [README.zh.md](README.zh.md).

## Commit conventions

Use concise Conventional Commit prefixes so history stays scannable: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`. Include an optional scope such as `feat(antigravity):` or `fix(client):` when helpful.

## Security issues

Do not post API keys, OAuth tokens, or unredacted CLI logs in public issues or PRs. If you discover a security boundary issue (such as credential leakage or approval bypass), open a private security advisory on GitHub or contact the maintainer privately before public disclosure.
