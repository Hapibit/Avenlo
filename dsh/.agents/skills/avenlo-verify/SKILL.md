---
name: avenlo-verify
description: Run deterministic Avenlo verification, overhead audits, protected-zone diff checks, and per-feature regression suites via `scripts/control-avenlo.ts` and materialized feature cards.
---

# Avenlo Verification Workflow

Use this skill before claiming any Avenlo host, client, or documentation change works. Drive checks through [`scripts/control-avenlo.ts`](../../../scripts/control-avenlo.ts) first, then run the targeted feature suite from `references/features/`.

## Quick Verification Ladder

1. Fast local check during iteration: `pnpm run control-avenlo -- doctor --quick --json`
2. Full deterministic gate pass (invariants, 24-task offline eval, diff audit, docs, Cordis wiring, casts): `pnpm run control-avenlo -- doctor --json`
3. Turn-1 schema overhead check (>=90% savings floor across >=69 tools, `standard`/`super-agent`): `pnpm run control-avenlo -- overhead --json`
4. Protected-zone and marker diff audit (`packages/core/*`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, workaround comments, unknown casts): `pnpm run control-avenlo -- diff-audit --json`
5. Ephemeral `.dsh-build/avenlo-eval` inspection (dry-run by default; pass `--apply` only when cleaning): `pnpm run control-avenlo -- cleanup --json`
6. Host and client typecheck plus production artifact build before delivery: `node --max-old-space-size=8192 ./node_modules/typescript/bin/tsc -b tsconfig.host.json`, `pnpm exec tsc -b tsconfig.client.json`, and `pnpm run build`

## Feature Map

Read only the feature card matching the subsystem you touched:

| Domain | Feature Card | Scope |
| --- | --- | --- |
| Memory | [memory.md](references/features/memory.md) | Bi-temporal PPR, 2-hop conflict closure, ReasoningBank procedural skills, MemRL Q-value rerank, FSRS |
| Knowledge | [knowledge.md](references/features/knowledge.md) | Standalone RAGLite plugin, PDF TOC outline, BM25F section weighting, citation spans, OOXML depth bounds |
| Practice & Pedagogy | [practice-pedagogy.md](references/features/practice-pedagogy.md) | Protected file slots, anti-ghostwriting hard locks, 4-tier diagnostic scaffolding loop |
| Observation & GUI | [observation-gui.md](references/features/observation-gui.md) | Level-1/Level-2 consent, Win32 UIA tree, `invoke_element` semantic control, `postActionDiff` verification |
| Graph, Explain & Deferral | [graph-explain-deferral.md](references/features/graph-explain-deferral.md) | Dynamic tool deferral (`avenlo_tools_search`), readonly PTC, explain widget sanitizer, graph patching |
| Companion, Pet & Voice | [companion-pet-voice.md](references/features/companion-pet-voice.md) | Persona CAS boundaries, root-session subagent guard, pet state, voice adapter |

## Failure Recovery Rules

- If a gate fails, run the exact `nextCommand` returned in JSON output rather than guessing.
- Never bypass failing checks by relaxing `scripts/verify-avenlo-invariants.ts`, deleting tests, or editing `packages/core/*`.
- If the same failure repeats twice under the same hypothesis, stop tweaking and test the hidden assumption directly.
