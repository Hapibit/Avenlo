# AGENTS.md — GitHub Actions

This repository runs two active workflows under `.github/workflows/`: [ci.yml](workflows/ci.yml) and [release-desktop.yml](workflows/release-desktop.yml).

[ci.yml](workflows/ci.yml) runs on `ubuntu-latest` with Node 24 and the pinned `pnpm` version from `package.json` on pushes to `main` (ignoring `**/*.md` and `docs/assets/**`), pull requests targeting `main`, and `workflow_dispatch`. It runs `verify-avenlo-invariants`, `verify-client-ui-i18n`, repository static invariants (`verify-no-unknown-casts`, `verify-client-route-resolution`, `verify-no-top-level-await`, `verify-client-domain-graph`, `verify-no-bare-dispatcher`), and the core Avenlo unit test suites (excluding `loader-composition.spec.ts`, which requires a full host build).

[release-desktop.yml](workflows/release-desktop.yml) runs on `windows-latest` under native `pwsh` on `v*` tag pushes and `workflow_dispatch`. It accepts `ocr_mode` (`full` or `lite`), optional `release_tag`, and optional `asset_name`, builds unsigned Windows x64 installers via `pnpm run package:desktop:win:x64:unsigned`, stages `.exe` installers with `SHA256SUMS*.txt`, uploads the workflow artifact, and attaches the staged files to the matching GitHub Release on tags or when `release_tag` is set.
