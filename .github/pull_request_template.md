## Summary

<!-- Describe what changed and why. Reference related issues with `Fixes #N` or `Refs #N`. -->

## Changes

- **Host / ACP core:**
- **Client UI / i18n:**
- **Docs / Tests:**

## Verification

- [ ] `pnpm run typecheck`
- [ ] `pnpm run build && pnpm run verify:bundle`
- [ ] `pnpm test`
- [ ] `pnpm run test:layer3` (if touching Host lifecycle, presets, projections, storage, or tool execution)
- [ ] Updated matching English/Chinese docs (`*.md` and `*.zh.md`) and `locale/en.json` + `locale/zh.json` where applicable
- [ ] Confirmed no personal paths, secrets, or `test/acp-smoke/results-*.json` files are included
