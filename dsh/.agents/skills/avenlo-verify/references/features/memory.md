# Feature Card: Avenlo Memory

## Entry Files

- Store & recall: [`packages/avenlo/memory/src/store.ts`](../../../../../packages/avenlo/memory/src/store.ts), [`store-recall.ts`](../../../../../packages/avenlo/memory/src/store-recall.ts), [`store-context.ts`](../../../../../packages/avenlo/memory/src/store-context.ts), [`store-lifecycle.ts`](../../../../../packages/avenlo/memory/src/store-lifecycle.ts)
- `node:sqlite` kernel & validity: [`runtime-db.ts`](../../../../../packages/avenlo/memory/src/runtime-db.ts), [`validity.ts`](../../../../../packages/avenlo/memory/src/validity.ts), [`store-usage.ts`](../../../../../packages/avenlo/memory/src/store-usage.ts), [`retrieval-harness.ts`](../../../../../packages/avenlo/memory/src/retrieval-harness.ts)
- Skills, FSRS & bridges: [`experience.ts`](../../../../../packages/avenlo/memory/src/experience.ts), [`fsrs.ts`](../../../../../packages/avenlo/memory/src/fsrs.ts), [`pedagogy-bridge.ts`](../../../../../packages/avenlo/memory/src/pedagogy-bridge.ts), [`subagent-bridge.ts`](../../../../../packages/avenlo/memory/src/subagent-bridge.ts), [`tools.ts`](../../../../../packages/avenlo/memory/src/tools.ts)

## Verification Commands

- Targeted SOTA suite: `pnpm exec vitest run packages/avenlo/memory/tests/sota-memory-upgrade.spec.ts`
- Full package suite: `pnpm exec vitest run packages/avenlo/memory/tests`
- Offline eval (`memory-sota`): `pnpm run control-avenlo -- eval --json`

## Non-AST Traps

- **SQLite handle pool & `win32` `EBUSY` (`runtime-db.ts`)**: `MemoryRuntimeDb` pools 8 LRU `node:sqlite` WAL handles (`busy_timeout=5000`, `statSync` check, `fencing_token` leases); tests or callers deleting memory dirs on Windows must call `closeRuntimeDb(dir)` / `closeAllRuntimeDbs()`.
- **Bi-temporal PPR & two-file forget (`validity.ts`, `store.ts`)**: `runBipartitePPR` prunes `validFrom`/`validTo` edges and marks 2-hop dependents (`MAX_STALE_SUSPECT_CLOSURE = 32`, skipping `> 48`-edge hubs) `stale_suspect` without mutating pinned records; forgetting writes `memories.json` before `recent.json` without cross-file rollback.
- **Strict deferral & Plan Mode (`tools.ts`, `retrieval-harness.ts`)**: default `strictEagerAllowlist: true` overrides `{ eager: true }` so only `avenlo_memory_search` loads Turn 1 unless prewarmed/allowlisted; Plan-mode recall never mutates caches, `memo_harness_state`, or usage counts.
