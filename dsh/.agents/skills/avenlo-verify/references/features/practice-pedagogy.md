# Feature Card: Avenlo Practice and Pedagogy

## Entry Files

- Anti-ghostwriting slots & test verification: [`packages/avenlo/practice/src/slots.ts`](../../../../../packages/avenlo/practice/src/slots.ts), [`remote.ts`](../../../../../packages/avenlo/practice/src/remote.ts), [`tools.ts`](../../../../../packages/avenlo/practice/src/tools.ts)
- 4-tier diagnostic scaffolding: [`pedagogy.ts`](../../../../../packages/avenlo/practice/src/pedagogy.ts)
- Monotonic mandates & handoff: [`mandate.ts`](../../../../../packages/avenlo/practice/src/mandate.ts), [`handoff.ts`](../../../../../packages/avenlo/practice/src/handoff.ts)

## Verification Commands

- Pedagogy & mandate suites: `pnpm exec vitest run packages/avenlo/practice/tests/pedagogy-loop.spec.ts packages/avenlo/practice/tests/mandate.spec.ts`
- Full package suite: `pnpm exec vitest run packages/avenlo/practice/tests`
- Offline eval (`pedagogy-practice`): `pnpm run control-avenlo -- eval --json`

## Non-AST Traps

- **Lexer slot & scaffold caps (`slots.ts`, `pedagogy.ts`)**: `validateProtectedFileEdit` locks human slots, confines AI edits to `AVENLO:AI-START/END`, enforces `MAX_SCAFFOLD_FUNCTION_LOGIC_LINES = 3`, `MAX_SCAFFOLD_LINE_CHARS = 120`, and `MAX_GO_OUTER_FUNCTION_LINES = 25`, and rejects control flow or proxy helpers; hints never relax locks, and `'avenlo/pedagogy-transfer-check'` is read-only.
- **Pure-test snapshotting & weakening (`tools.ts`)**: under `'protected-core'`, raw shells block except `isPureTestCommand`, which snapshots protected files (`2000` files / `1 MiB` file / `32 MiB` total), blocks background promotion, restores tampered files, and runs `detectTestWeakening` before `'avenlo/practice-verified'`.
- **`TaskMandate` & corrupt state (`mandate.ts`, `tools.ts`)**: subagents freeze 4-domain `PolicyRevisionVector` (`practice`, `observation`, `knowledge`, `silent`) across `initial`/`dispatch`/`output` (`mandate-stale` on drift); corrupt `$DSH_HOME/avenlo/practice/<sessionId>.json` fails closed to a `.corrupt.` backup.
