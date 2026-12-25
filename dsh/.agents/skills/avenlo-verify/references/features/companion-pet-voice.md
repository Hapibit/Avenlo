# Feature Card: Companion, Pet, and Voice

## Entry Files

- Companion: [`packages/avenlo/companion/src/store.ts`](../../../../../packages/avenlo/companion/src/store.ts), [`kv-cache-shield.ts`](../../../../../packages/avenlo/companion/src/kv-cache-shield.ts), [`core-db-client.ts`](../../../../../packages/avenlo/companion/src/core-db-client.ts), [`persona-tree.ts`](../../../../../packages/avenlo/companion/src/persona-tree.ts), [`remote.ts`](../../../../../packages/avenlo/companion/src/remote.ts)
- Pet: [`packages/avenlo/pet/src/index.ts`](../../../../../packages/avenlo/pet/src/index.ts), [`store.ts`](../../../../../packages/avenlo/pet/src/store.ts), [`tools.ts`](../../../../../packages/avenlo/pet/src/tools.ts), [`file-organizer.ts`](../../../../../packages/avenlo/pet/src/file-organizer.ts), [`file-organizer-rules.ts`](../../../../../packages/avenlo/pet/src/file-organizer-rules.ts), [`desktop-watcher.ts`](../../../../../packages/avenlo/pet/src/desktop-watcher.ts), [`proactive-engine.ts`](../../../../../packages/avenlo/pet/src/proactive-engine.ts)
- Voice: [`packages/avenlo/voice/src/index.ts`](../../../../../packages/avenlo/voice/src/index.ts), [`controller.ts`](../../../../../packages/avenlo/voice/src/controller.ts), [`local-sapi-tts.ts`](../../../../../packages/avenlo/voice/src/local-sapi-tts.ts), [`broadcast-cache.ts`](../../../../../packages/avenlo/voice/src/broadcast-cache.ts)

## Verification Commands

- Targeted traps: `pnpm exec vitest run packages/avenlo/companion/tests/kv-cache-shield.spec.ts packages/avenlo/companion/tests/core-sqlite-and-arbiter.spec.ts packages/avenlo/pet/tests/appearance.spec.ts packages/avenlo/pet/tests/file-organizer.spec.ts packages/avenlo/voice/tests/local-sapi-tts.spec.ts`
- Full suites: `pnpm exec vitest run packages/avenlo/companion/tests packages/avenlo/pet/tests packages/avenlo/voice/tests`

## Non-AST Traps

- **KV-Cache float shield (`kv-cache-shield.ts`)**: `quantizeCompanionSnapshotForPluginState` strips `subjective_insight` from `pluginState` and quantizes mood/vitals axes to `0.01` (`passiveFloatDriftOnly`) so passive time-decay never busts prefixes; ambient drift freezes 20 min.
- **SQLite WAL identity & KnownFolder (`core-db-client.ts`, `desktop-watcher.ts`)**: `avenlo-core.sqlite` WAL pool validates file identity via `statSync`, nests writes in `SAVEPOINT`s, and releases idle handles via `unref()`; `desktop-watcher.ts` checks `HKCU\...\User Shell Folders\Desktop` for OneDrive redirection.
- **Appearance lease & ReDoS (`pet/src/store.ts`, `index.ts`, `file-organizer-rules.ts`)**: `pendingAppearance` blocks other writes (except disable) and revoked leases never cross I/O without a new decode generation; `ctx.avenloPetPresence` is RAM-only; user `RegExp` is banned.
- **Silence tiers & SAPI child (`voice/src/controller.ts`, `local-sapi-tts.ts`)**: `proactivity === 0` mutes `avenloReminderSpeech` / proactive speech, not user calls (only `silent`/`muted` does); `PersistentSapiTtsHost` spawns a clean-env `win32` NDJSON `System.Speech` child (`60 s` idle recycle).
