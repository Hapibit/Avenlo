# Feature Card: Avenlo Practice and Pedagogy

## Entry Files

- Anti-ghostwriting protected slots and file-edit enforcement: [`packages/avenlo/practice/src/slots.ts`](../../../../../packages/avenlo/practice/src/slots.ts), [`remote.ts`](../../../../../packages/avenlo/practice/src/remote.ts)
- 4-tier diagnostic scaffolding loop: [`pedagogy.ts`](../../../../../packages/avenlo/practice/src/pedagogy.ts)
- Tool registration and deferral hook: [`tools.ts`](../../../../../packages/avenlo/practice/src/tools.ts)

## Verification Commands

- Pedagogy loop suite: `pnpm exec vitest run packages/avenlo/practice/tests/pedagogy-loop.spec.ts`
- Full package suite: `pnpm exec vitest run packages/avenlo/practice/tests`
- Offline eval slice (`pedagogy-practice`): `pnpm run control-avenlo -- eval --json`

## Invariants and Gotchas

- Diagnostic scaffolding hints must never loosen `slots.ts` protected-slot edit blocks or leak full solution code in student-locked regions.
- `'avenlo/pedagogy-transfer-check'` is a read-only Cordis event emitted when advancing from guided hints to independent transfer verification.
- `ctx.pluginState.register` is locked to domain `'avenlo-practice'`.
