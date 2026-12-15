# Avenlo Runtime (`dsh`)

Avenlo's desktop & web runtime monorepo, built on the open-source plugin-based **DeepSeek Harness (`dsh`)** architecture powered by [Cordis](https://github.com/cordiverse/cordis).

For product overview, screenshots, and launch showcase, see the top-level [Avenlo README](../README.md).

## Workspace Layout

- `apps/` — Application entrypoints (`desktop`, `desktop-host`, `web`, `cli`, `plugin-market-generator`)
- `packages/avenlo/` — Avenlo domain services (`memory`, `companion`, `knowledge`, `graph`, `explain`, `practice`, `observation`, `pet`, `voice`)
- `packages/client/` — Web & Desktop client UI plugins (`ui-avenlo-*`, `ui-chat`, `ui-commands`, `ui-plugin-manager`, etc.)
- `packages/compaction/`, `packages/guard/`, `packages/mcp/`, `packages/subagent/` — Harness context compaction, guardrails, MCP lazy-loading, and subagent orchestration
- `config/` — Auxiliary Vitest suite configs (`config/vitest/`) and static-analysis config (`config/jscpd.json`)
- `DESIGN.md` — Avenlo visual & UI design system ([DESIGN.md](DESIGN.md))
- `docs/` — Architecture ([docs/architecture.md](docs/architecture.md)) and development guide ([docs/development.md](docs/development.md))
- `scripts/` — Build, catalog generation, and static invariant verification gates

## Quick Start

```sh
pnpm install
pnpm run build
pnpm dsh web
```

- `pnpm run dev:web` — Build, serve, and live-rebuild Web client bundles on edit.
- `pnpm run start:desktop` — Launch the built Desktop application.
- `pnpm run verify-avenlo-invariants` — Verify Avenlo service invariants and `@Remote` contracts.

For AI agents and contributors working in this workspace, follow [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE) — Third-party notices are documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
