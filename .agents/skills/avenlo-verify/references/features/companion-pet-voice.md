# Feature Card: Companion, Pet, and Voice

## Entry Files

- Companion persona CAS boundary and root-session guard: [`packages/avenlo/companion/src/store.ts`](../../../../../packages/avenlo/companion/src/store.ts), [`remote.ts`](../../../../../packages/avenlo/companion/src/remote.ts)
- Pet state store and actions: [`packages/avenlo/pet/src/index.ts`](../../../../../packages/avenlo/pet/src/index.ts), [`tools.ts`](../../../../../packages/avenlo/pet/src/tools.ts)
- Voice service: [`packages/avenlo/voice/src/index.ts`](../../../../../packages/avenlo/voice/src/index.ts)

## Verification Commands

- Companion, pet, and voice suites: `pnpm exec vitest run packages/avenlo/companion/tests packages/avenlo/pet/tests packages/avenlo/voice/tests`
- Boundary AST invariants: `pnpm run verify-avenlo-invariants`

## Invariants and Gotchas

- `applyBase()` in `companion/src/store.ts` may only be called inside `previewPersona` or `updatePersona`.
- `assertLiveRootSession` in `companion/src/remote.ts` must reject `session.header.origin === 'subagent'`.
- `avenlo-companion:expression` context must never inject `avenloMemoryDigest`, and every `systemPrompt.context(...)` call in Avenlo must set `required: true` and `interpolate: false`.
