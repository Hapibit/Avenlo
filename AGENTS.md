# AGENTS.md — Avenlo Repository

Desktop AI companion monorepo (`https://github.com/Hapibit/Avenlo`). Overview: [README.md](README.md) / [README.en.md](README.en.md); all runtime code, packages, docs, and gates live at the repository root (Node `^24.22.3 || >=26.13.1`, `pnpm@11.28.5`). Ignore `dsh-plugins/` for edits and rules (third-party reference repos; never glob `**/AGENTS.md` at repo root).

## Entry Maps

- [Source guide](docs/source.zh.md) lists the working directories. The default Vitest entry stays at `vitest.config.ts`, with [specialized suites](config/vitest/) and [project policies](docs/project/) in their own directories.
- Runtime, commands, and conventions: [Harness conventions](.agents/HARNESS.md); visual tokens: [DESIGN.md](DESIGN.md); architecture & 10 Avenlo services: [docs/architecture.md](docs/architecture.md), [docs/subsystems/avenlo-services.md](docs/subsystems/avenlo-services.md).
- Subtree rules: [packages/AGENTS.md](packages/AGENTS.md), [packages/client/AGENTS.md](packages/client/AGENTS.md), [docs/AGENTS.md](docs/AGENTS.md).
- **Skydive, live voice & desktop takeover** (`observation`, `voice`, `ui-avenlo-observation`, `apps/desktop`): read [packages/avenlo/observation/AGENTS.md](packages/avenlo/observation/AGENTS.md) before editing.
- The [Companion workspace](packages/client/ui-avenlo-memory/src/client/MemoryEntry.tsx) has separate owner and conversation navigation. Check the [overview](packages/client/ui-avenlo-memory/src/client/CompanionLifeHero.tsx) with the optional [pet preview](packages/client/ui-avenlo-memory/src/client/CompanionPortrait.tsx) and the text fallback. Diary and schedule open on request. Use local fixtures for [QQ settings](packages/client/ui-avenlo-memory/src/client/qq/QqCompanionPane.tsx) layout checks.
- [Memory book](packages/client/ui-avenlo-memory/src/client/MemoryEntry.tsx) shares [record rows](packages/client/ui-avenlo-memory/src/client/MemoryRecordRow.tsx) across the sidebar popover and full page. Check both widths. The [diary](packages/client/ui-avenlo-memory/src/client/LifePane.tsx) opens in the owner’s Life view and sorts a copy for reading.
- [Avenlo brand artwork](packages/client/ui-avenlo-brand/src/client/Brand.tsx) supplies the mark for the root READMEs, desktop icons, tray, and installer. Follow the [desktop asset workflow](apps/desktop/README.md#key-technical-decisions) to regenerate the native assets, and check the [brand regression](apps/desktop/tests/tray-icon.spec.ts) before packaging.

## Hard Boundaries & Repo Hazards

- **Protected zones**: never edit or delete `packages/client/ui-primitives/*` (must remain 100% 0-diff), `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `docs/assets/showcase/*`, `packages/avenlo/observation/FREEFALL-LICENSE.txt`, or `~/.dsh`. Surgical, zero-Avenlo-coupling edits to `packages/core/*` and other governed shared upstream trees are permitted only when registered with motivation, conservation invariant, and regression test in [avenlo-base-modifications.md](docs/architecture/avenlo-base-modifications.md) and [avenlo-base-modifications.zh.md](docs/architecture/avenlo-base-modifications.zh.md).
- **Git & privacy**: never run `git commit`, `git push`, or `git merge` without explicit user approval, and never push from an upstream checkout (upstream `deepseek-ai/deepseek-harness`). Never read, print, or commit `.env`, keys, tokens, cookies, or private keys (`.env.example` only); keep DeepSeek login/telemetry `disabled: true`.
- **Stdio & Windows safety**: never write `console.(log|debug|info|dir|table)` or `process.stdout.write` in host/stdio services (use `ctx.logger` or stderr `console.warn`); truncate UTF-16 text surrogate-safely; block Windows NT `\??\*` / `/??/*` device prefixes alongside `\\?\` / `\\.\`.

## Verification (run at repository root)

Run `pnpm install --frozen-lockfile`, `pnpm run typecheck`, `pnpm run lint`, `pnpm run test`, `pnpm run verify-avenlo-invariants`, `pnpm run doc-sync`, and `pnpm run build` (`build:artifacts` + `build:check`) scoped to changed surfaces; stop temporary servers before finishing. For settings UI changes (`Settings & Help → Settings`), verify unavailable, draft, and saved states across both themes, and include voice client tests explicitly (`test:gui` covers `packages/client` and `packages/host` only).
