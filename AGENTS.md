# AGENTS.md — Avenlo Repository

Desktop AI companion monorepo (`https://github.com/Hapibit/Avenlo`). Overview: [README.md](README.md) / [README.en.md](README.en.md); all runtime code, packages, docs, and gates live under `dsh/` (Node `^24.22.3 || >=26.13.1`, `pnpm@11.28.5`). Ignore `dsh-plugins/` for edits and rules (third-party reference repos; never glob `**/AGENTS.md` at repo root).

## Entry Maps

- [Source guide](dsh/README.zh.md) lists the working directories. The default Vitest entry stays at `dsh/vitest.config.ts`, with [specialized suites](dsh/config/vitest/) and [project policies](dsh/docs/project/) in their own directories.
- Runtime, commands, and conventions: [dsh/AGENTS.md](dsh/AGENTS.md); visual tokens: [dsh/DESIGN.md](dsh/DESIGN.md); architecture & 10 Avenlo services: [dsh/docs/architecture.md](dsh/docs/architecture.md), [dsh/docs/subsystems/avenlo-services.md](dsh/docs/subsystems/avenlo-services.md).
- Subtree rules: [dsh/packages/AGENTS.md](dsh/packages/AGENTS.md), [dsh/packages/client/AGENTS.md](dsh/packages/client/AGENTS.md), [dsh/docs/AGENTS.md](dsh/docs/AGENTS.md).
- **Skydive, live voice & desktop takeover** (`observation`, `voice`, `ui-avenlo-observation`, `apps/desktop`): read [dsh/packages/avenlo/observation/AGENTS.md](dsh/packages/avenlo/observation/AGENTS.md) before editing.
- The [Companion workspace](dsh/packages/client/ui-avenlo-memory/src/client/MemoryEntry.tsx) has separate owner and conversation navigation. Check the [overview](dsh/packages/client/ui-avenlo-memory/src/client/CompanionLifeHero.tsx) with the optional [pet preview](dsh/packages/client/ui-avenlo-memory/src/client/CompanionPortrait.tsx) and the text fallback. Diary and schedule open on request. Use local fixtures for [QQ settings](dsh/packages/client/ui-avenlo-memory/src/client/qq/QqCompanionPane.tsx) layout checks.
- [Memory book](dsh/packages/client/ui-avenlo-memory/src/client/MemoryEntry.tsx) shares [record rows](dsh/packages/client/ui-avenlo-memory/src/client/MemoryRecordRow.tsx) across the sidebar popover and full page. Check both widths. The [diary](dsh/packages/client/ui-avenlo-memory/src/client/LifePane.tsx) opens in the owner’s Life view and sorts a copy for reading.
- [Avenlo brand artwork](dsh/packages/client/ui-avenlo-brand/src/client/Brand.tsx) supplies the mark for the root READMEs, desktop icons, tray, and installer. Follow the [desktop asset workflow](dsh/apps/desktop/README.md#key-technical-decisions) to regenerate the native assets, and check the [brand regression](dsh/apps/desktop/tests/tray-icon.spec.ts) before packaging.

## Hard Boundaries & Repo Hazards

- **Protected zones**: never edit or delete `dsh/packages/client/ui-primitives/*` (must remain 100% 0-diff), `dsh/pnpm-lock.yaml`, `dsh/pnpm-workspace.yaml`, `dsh/docs/assets/showcase/*`, `dsh/packages/avenlo/observation/FREEFALL-LICENSE.txt`, or `~/.dsh`. Surgical, zero-Avenlo-coupling edits to `dsh/packages/core/*` and other governed shared upstream trees are permitted only when registered with motivation, conservation invariant, and regression test in [avenlo-base-modifications.md](dsh/docs/architecture/avenlo-base-modifications.md) and [avenlo-base-modifications.zh.md](dsh/docs/architecture/avenlo-base-modifications.zh.md).
- **Git & privacy**: never run `git commit`, `git push`, or `git merge` without explicit user approval, and never push from nested `dsh/.git` (upstream `deepseek-ai/deepseek-harness`). Never read, print, or commit `.env`, keys, tokens, cookies, or private keys (`.env.example` only); keep DeepSeek login/telemetry `disabled: true`.
- **Stdio & Windows safety**: never write `console.(log|debug|info|dir|table)` or `process.stdout.write` in host/stdio services (use `ctx.logger` or stderr `console.warn`); truncate UTF-16 text surrogate-safely; block Windows NT `\??\*` / `/??/*` device prefixes alongside `\\?\` / `\\.\`.

## Verification (run inside `dsh/`)

Run `pnpm install --frozen-lockfile`, `pnpm run typecheck`, `pnpm run lint`, `pnpm run test`, `pnpm run verify-avenlo-invariants`, `pnpm run doc-sync`, and `pnpm run build` (`build:artifacts` + `build:check`) scoped to changed surfaces; stop temporary servers before finishing. For settings UI changes (`Settings & Help → Settings`), verify unavailable, draft, and saved states across both themes, and include voice client tests explicitly (`test:gui` covers `packages/client` and `packages/host` only).
