# Feature Card: Avenlo Observation and Desktop GUI

## Entry Files

- Consent & R0/R1/R2 risk: [`packages/avenlo/observation/src/consent.ts`](../../../../../packages/avenlo/observation/src/consent.ts), [`index.ts`](../../../../../packages/avenlo/observation/src/index.ts)
- Local backend, CUA worker & Win32 FFI: [`backend.ts`](../../../../../packages/avenlo/observation/src/backend.ts), [`backend-cua-worker.ts`](../../../../../packages/avenlo/observation/src/backend-cua-worker.ts), [`cua-worker-entry.ts`](../../../../../packages/avenlo/observation/src/cua-worker-entry.ts), [`cua-driver-loader.ts`](../../../../../packages/avenlo/observation/src/cua-driver-loader.ts)
- Control, `postActionDiff` & pulse: [`tools-control.ts`](../../../../../packages/avenlo/observation/src/tools-control.ts), [`tools-verify.ts`](../../../../../packages/avenlo/observation/src/tools-verify.ts), [`ambient-sense.ts`](../../../../../packages/avenlo/observation/src/ambient-sense.ts), [`tools.ts`](../../../../../packages/avenlo/observation/src/tools.ts)

## Verification Commands

- Hybrid UIA & worker suites: `pnpm exec vitest run packages/avenlo/observation/tests/hybrid-control.spec.ts packages/avenlo/observation/tests/cua-worker-and-consent.spec.ts`
- Full package suite: `pnpm exec vitest run packages/avenlo/observation/tests`
- Offline eval (`observation-uia`): `pnpm run control-avenlo -- eval --json`

## Non-AST Traps

- **TOCTOU consent & password guard (`tools-control.ts`, `consent.ts`)**: control captures `states.generation` and `consent.controlGeneration` before `authorize()` and re-checks them plus `!signal.aborted` after resolution; `invoke_element` and `PASSWORD_GUARDED_ACTIONS` block password controls and scrub secret patterns.
- **Abort & multi-monitor scoping**: `turn/end` (`reason.kind === 'aborted'`) revokes `control` grants while keeping `observe` grants; Tier-2 `control` rejects `screen:all` and `screen:N` (read-only observe scopes).
- **Win32 DPI, CUA worker & `postActionDiff` (`backend.ts`, `backend-cua-worker.ts`, `tools-verify.ts`)**: default `'screen'` vs `'image'` (`mapImageCoordsToScreen`) mismatch misses DPI-scaled targets; `CuaWorkerClient` spawns `.js` via `ELECTRON_RUN_AS_NODE=1` vs `.ts` via `--import tsx/esm`, `cua-driver-loader.ts` lazy-loads `koffi@3.1.1`, and `postActionDiff` caps dirty-rect probes at `150 ms` (`verify_state` `250 ms`).
