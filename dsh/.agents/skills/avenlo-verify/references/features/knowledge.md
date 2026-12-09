# Feature Card: Avenlo Knowledge

## Entry Files

- Multi-format parsers and native PDF TOC outline: [`packages/avenlo/knowledge/src/parsers.ts`](../../../../../packages/avenlo/knowledge/src/parsers.ts), [`parsers-office.ts`](../../../../../packages/avenlo/knowledge/src/parsers-office.ts)
- Retrieval, BM25F section scoring, and linear-time citation span verification: [`raglite/citations.ts`](../../../../../packages/avenlo/knowledge/src/raglite/citations.ts), [`tools.ts`](../../../../../packages/avenlo/knowledge/src/tools.ts)
- Standalone plugin wiring: [`cordis.patch.yml`](../../../../../packages/avenlo/knowledge/cordis.patch.yml), [`package.json`](../../../../../packages/avenlo/knowledge/package.json)

## Verification Commands

- Targeted SOTA suite: `pnpm exec vitest run packages/avenlo/knowledge/tests/sota-knowledge-upgrade.spec.ts`
- Full package suite: `pnpm exec vitest run packages/avenlo/knowledge/tests`
- Isolation invariants: `pnpm run verify-avenlo-invariants`

## Invariants and Gotchas

- `packages/avenlo/knowledge` must stay isolated from `packages/bundle/web-app/cordis.patch.yml` and must never register into `ctx.pluginState`.
- Core KB tools (`avenlo_kb_search`, `avenlo_kb_read`, `avenlo_kb_outline`) stay eager; `avenlo_kb_status` and `avenlo_kb_sync` defer when `ctx.avenloToolDeferral` is mounted.
- OOXML parsers enforce both archive inflation caps (`MAX_OFFICE_UNCOMPRESSED_BYTES`) and XML recursion depth ceilings (`MAX_OFFICE_XML_DEPTH`).
