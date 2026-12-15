# AGENTS.md — GitHub Actions

Active workflows live under `.github/workflows/`: [ci.yml](workflows/ci.yml) and [release-desktop.yml](workflows/release-desktop.yml). Read those YAML files directly as the source of truth for triggers, Node/`pnpm` pins, and job matrices.

- **Non-obvious CI gotcha**: `ci.yml` excludes `loader-composition.spec.ts` because it requires a full host artifact build before running; `release-desktop.yml` builds unsigned Windows x64 installers under native `pwsh` on `windows-latest`.
