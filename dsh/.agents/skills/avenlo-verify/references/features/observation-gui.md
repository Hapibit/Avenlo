# Feature Card: Avenlo Observation and Desktop GUI

## Entry Files

- Consent state and revocation guards: [`packages/avenlo/observation/src/consent.ts`](../../../../../packages/avenlo/observation/src/consent.ts), [`index.ts`](../../../../../packages/avenlo/observation/src/index.ts)
- Win32 PowerShell persistent host, UIA inspector, and `invoke_element`: [`backend.ts`](../../../../../packages/avenlo/observation/src/backend.ts), [`backend-win32-exec.ts`](../../../../../packages/avenlo/observation/src/backend-win32-exec.ts), [`win32-ps-bootstrap.ts`](../../../../../packages/avenlo/observation/src/win32-ps-bootstrap.ts), [`win32-ps-input.ts`](../../../../../packages/avenlo/observation/src/win32-ps-input.ts)
- Ambient MAD visual change detector and tool schemas: [`ambient-sense.ts`](../../../../../packages/avenlo/observation/src/ambient-sense.ts), [`tools.ts`](../../../../../packages/avenlo/observation/src/tools.ts)

## Verification Commands

- Hybrid UIA control and diff suite: `pnpm exec vitest run packages/avenlo/observation/tests/hybrid-control.spec.ts`
- Full package suite: `pnpm exec vitest run packages/avenlo/observation/tests`
- Offline eval slice (`observation-uia`): `pnpm run control-avenlo -- eval --json`

## Invariants and Gotchas

- `invoke_element` requires Level-2 `control` consent, rechecks consent generation after execution, skips password controls, and scrubs secret patterns from returned receipts.
- Aborting a Session turn (`turn/end` with `reason.kind === 'aborted'`) revokes temporary `control` grants while keeping read-only `observe` grants intact.
- Tier-2 `control` actions stay confined to the primary display (`screen`) or an explicit window target (`screen:all` and `screen:N` are rejected by `consent.ts` and `backend.ts` as read-only observation scopes).
