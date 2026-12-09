# Feature Card: Graph, Explain, and Tool Deferral

## Entry Files

- Dynamic tool deferral service and bilingual BM25 search (`avenlo_tools_search`): [`packages/avenlo/explain/src/tool-deferral.ts`](../../../../../packages/avenlo/explain/src/tool-deferral.ts)
- Explain widget sanitizer and readonly PTC filter: [`sanitize.ts`](../../../../../packages/avenlo/explain/src/sanitize.ts), [`readonly-ptc.ts`](../../../../../packages/avenlo/explain/src/readonly-ptc.ts)
- Structured graph patching: [`packages/avenlo/graph/src/patch.ts`](../../../../../packages/avenlo/graph/src/patch.ts)
- Bundle wiring and TS path mapping: [`packages/bundle/web-app/cordis.patch.yml`](../../../../../packages/bundle/web-app/cordis.patch.yml), [`tsconfig.base.json`](../../../../../tsconfig.base.json)

## Verification Commands

- Deferral and explain suites: `pnpm exec vitest run packages/avenlo/explain/tests/tool-deferral.spec.ts packages/avenlo/explain/tests/readonly-ptc.spec.ts`
- Graph suite: `pnpm exec vitest run packages/avenlo/graph/tests`
- Schema overhead gate: `pnpm run control-avenlo -- overhead --json`

## Invariants and Gotchas

- `AvenloToolDeferralService` activates tools dynamically into `agent.ctx.tools` (not `deferLoading: true`) so both DeepSeek native and `llm-pi-ai` adapters work without dropping promoted tools.
- `avenlo_tools_search` stays included in `READONLY_PTC_EXCLUDED_TOOLS` so readonly PTC sessions omit it and never loop on tool promotion.
- Any new subpath export mounted in `cordis.patch.yml` requires matching `package.json` exports and `tsconfig.base.json` paths (`verify-cordis-config`).
