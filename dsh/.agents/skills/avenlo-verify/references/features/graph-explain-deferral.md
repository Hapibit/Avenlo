# Feature Card: Graph, Explain, and Tool Deferral

## Entry Files

- Deferral & prewarm (`avenlo_tools_search`): [`packages/avenlo/explain/src/tool-deferral.ts`](../../../../../packages/avenlo/explain/src/tool-deferral.ts)
- Widget sanitizer & readonly PTC: [`sanitize.ts`](../../../../../packages/avenlo/explain/src/sanitize.ts), [`readonly-ptc.ts`](../../../../../packages/avenlo/explain/src/readonly-ptc.ts)
- Graph tools, patch, layout & Remote: [`packages/avenlo/graph/src/tools.ts`](../../../../../packages/avenlo/graph/src/tools.ts), [`patch.ts`](../../../../../packages/avenlo/graph/src/patch.ts), [`compound-layout.ts`](../../../../../packages/avenlo/graph/src/compound-layout.ts), [`remote.ts`](../../../../../packages/avenlo/graph/src/remote.ts)

## Verification Commands

- Deferral & explain: `pnpm exec vitest run packages/avenlo/explain/tests/tool-deferral.spec.ts packages/avenlo/explain/tests/readonly-ptc.spec.ts packages/avenlo/explain/tests/real-preset-deferral.spec.ts`
- Graph suite: `pnpm exec vitest run packages/avenlo/graph/tests`
- Turn-1 schema floor (>=90%): `pnpm run control-avenlo -- overhead --json`

## Non-AST Traps

- **Never set `deferLoading: true`**: `AvenloToolDeferralService` dynamically registers into `agent.ctx.tools` so DeepSeek native and `llm-pi-ai` adapters never strip promoted schemas; `avenlo_tools_search` must never claim to activate `mcp__*` `deferLoading: true` stubs.
- **`strictEagerAllowlist: true` & prewarm TTL**: default `strictEagerAllowlist: true` overrides module `{ eager: true }` flags — only `DEFAULT_EAGER_AVENLO_TOOLS` (`avenlo_tools_search`, `avenlo_memory_search`) + `DEFAULT_EAGER_INHERITED_TOOLS` load Turn 1 unless `eagerTools` or `PLAIN_LANGUAGE_PREWARM_RULES` (`prewarmTtlTurns = 2`) promote them.
- **PTC loop guard & Explain CSP**: keep `avenlo_tools_search` in `READONLY_PTC_EXCLUDED_TOOLS` (`runtime.supportsStrictReadOnlyProcess` required); `prepareExplainWidgetMeta` rejects external `http(s)` URLs and `<iframe>`/`<object>`/`<embed>` (128 KiB cap), keeping instructions in tool descriptions for KV-Cache stability.
- **Graph hash & global fallback (`graph/src/tools.ts`, `remote.ts`)**: existing writes/patches require SHA-256 `expected_hash` under `withFileLock`; workspace-less sessions fall back to `$DSH_HOME/avenlo/graphs`, and `prepareEdit` tickets expire on Host Session replacement.
