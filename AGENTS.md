# AGENTS.md — Avenlo Repository

Desktop AI companion monorepo (`https://github.com/Hapibit/Avenlo`). Overview lives in [README.md](README.md) and [README.en.md](README.en.md); all runtime code, packages, docs, and gates live under `dsh/`.

## Entry Maps

- Runtime, commands, and engineering conventions: [dsh/AGENTS.md](dsh/AGENTS.md).
- Visual tokens & responsive shell contracts: [dsh/DESIGN.md](dsh/DESIGN.md); architecture & 9 Avenlo services: [dsh/docs/architecture.md](dsh/docs/architecture.md), [dsh/docs/subsystems/avenlo-services.md](dsh/docs/subsystems/avenlo-services.md).
- Subtree rules: [dsh/packages/AGENTS.md](dsh/packages/AGENTS.md), [dsh/packages/client/AGENTS.md](dsh/packages/client/AGENTS.md), [dsh/docs/AGENTS.md](dsh/docs/AGENTS.md).

## Hard Boundaries

- **Protected zones**: never edit or delete `dsh/packages/core/*`, `dsh/pnpm-lock.yaml`, `dsh/pnpm-workspace.yaml`, `dsh/docs/assets/showcase/*`, or user data under `~/.dsh`.
- **Git boundary**: outer repo (`origin = Hapibit/Avenlo`) tracks `dsh/` as regular files. Never run `git commit`, `git push`, or `git merge` without explicit user approval, and never push from nested `dsh/.git` (upstream `deepseek-ai/deepseek-harness`).
- **Credentials & hygiene**: never read, print, or commit `.env`, keys, tokens, cookies, or private keys (`.env.example` only); stop temporary servers/background processes when done and report only executed verification outputs.

## Quick Commands (run inside `dsh/`)

```sh
pnpm install --frozen-lockfile                # Node ^22.19.0 || >=24.0.0, pnpm@11.28.5
pnpm run build                                # build:artifacts + build:check
pnpm run dev:web | start:web | start:desktop  # local Web or Electron Desktop launch
```
