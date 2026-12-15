# Feature Card: Avenlo Knowledge

## Entry Files

- Parsers, OOXML caps & PDF TOC: [`packages/avenlo/knowledge/src/parsers.ts`](../../../../../packages/avenlo/knowledge/src/parsers.ts), [`parsers-office.ts`](../../../../../packages/avenlo/knowledge/src/parsers-office.ts), [`parsers-pdf.ts`](../../../../../packages/avenlo/knowledge/src/parsers-pdf.ts)
- `node:sqlite` RAGLite/Codfish index, worker & citations: [`raglite/sqlite-index.ts`](../../../../../packages/avenlo/knowledge/src/raglite/sqlite-index.ts), [`store.ts`](../../../../../packages/avenlo/knowledge/src/raglite/store.ts), [`multi-access.ts`](../../../../../packages/avenlo/knowledge/src/raglite/multi-access.ts), [`citations.ts`](../../../../../packages/avenlo/knowledge/src/raglite/citations.ts), [`codfish/index-worker.ts`](../../../../../packages/avenlo/knowledge/src/codfish/index-worker.ts), [`tools.ts`](../../../../../packages/avenlo/knowledge/src/tools.ts)

## Verification Commands

- Targeted SOTA suite: `pnpm exec vitest run packages/avenlo/knowledge/tests/sota-knowledge-upgrade.spec.ts`
- Full package suite: `pnpm exec vitest run packages/avenlo/knowledge/tests`
- Offline eval (`knowledge-sota`): `pnpm run control-avenlo -- eval --json`

## Non-AST Traps

- **SQLite worker locks (`win32` `EBUSY`) & abort**: RAGLite (`raglite-sqlite-v1.sqlite`) and Codfish (`codfish-v1.2.6.sqlite`) share `codfish/index-worker.ts` with `SharedArrayBuffer` cancellation; removing libraries or temp dirs on Windows must await `disposeKnowledgeWorker(dbPath)` / `closeRagliteDatabases()` to avoid `EBUSY`.
- **SQLite schema & matrix ceiling (`sqlite-index.ts`)**: enforces `RAGLITE_APP_ID` and monotonic `RAGLITE_SCHEMA_VERSION = 3` (`RagliteSchemaError` on higher versions), streaming vectors from SQLite once cached dense matrices exceed `8` entries / `32 MiB`.
- **OOXML & strict deferral (`parsers-office.ts`, `tools.ts`)**: OOXML caps `MAX_OFFICE_UNCOMPRESSED_BYTES` (32 MiB) and `MAX_OFFICE_XML_DEPTH` (64); `tools.ts` marks `search`/`read`/`outline` `{ eager: true }`, which `strictEagerAllowlist: true` still defers until prewarmed or allowlisted.
