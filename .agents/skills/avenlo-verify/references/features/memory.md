# Feature Card: Avenlo Memory

## Entry Files

- Store and recall pipeline: [`packages/avenlo/memory/src/store.ts`](../../../../../packages/avenlo/memory/src/store.ts), [`store-recall.ts`](../../../../../packages/avenlo/memory/src/store-recall.ts), [`store-context.ts`](../../../../../packages/avenlo/memory/src/store-context.ts)
- Bi-temporal validity and 2-hop conflict closure: [`validity.ts`](../../../../../packages/avenlo/memory/src/validity.ts), [`runtime-db.ts`](../../../../../packages/avenlo/memory/src/runtime-db.ts), [`store-usage.ts`](../../../../../packages/avenlo/memory/src/store-usage.ts)
- ReasoningBank procedural skill distillation: [`experience.ts`](../../../../../packages/avenlo/memory/src/experience.ts), [`experience-tools.ts`](../../../../../packages/avenlo/memory/src/experience-tools.ts), [`tools.ts`](../../../../../packages/avenlo/memory/src/tools.ts)

## Verification Commands

- Targeted SOTA suite: `pnpm exec vitest run packages/avenlo/memory/tests/sota-memory-upgrade.spec.ts`
- Full package suite: `pnpm exec vitest run packages/avenlo/memory/tests`
- Offline eval slice (`memory-sota`): `pnpm run control-avenlo -- eval --json`

## Invariants and Gotchas

- `validFrom`/`validTo` pruning must reject expired edges during PPR graph traversal and mark 2-hop dependents `stale_suspect` on contradiction without mutating user-pinned records.
- Core memory tools (`avenlo_memory_search`, `avenlo_memory_remember`, `avenlo_memory_correct`, `avenlo_memory_index`) remain eager on Turn 1; auxiliary tools register through optional `ctx.avenloToolDeferral`.
- Every `@Remote` method in `remote.ts` must reach a `principal.kind` owner guard (`verify-avenlo-invariants`).
