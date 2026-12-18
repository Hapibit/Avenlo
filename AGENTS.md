# AGENTS.md

Avenlo runtime workspace built on Cordis / `dsh`. Read [DESIGN.md](DESIGN.md) for visual tokens and [docs/architecture.md](docs/architecture.md) before changing `packages/`.

## Guardrails

- **Protected zones**: never edit `packages/core/*`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `docs/assets/showcase/*`, or `~/.dsh`. Never read or commit `.env`, secrets, or tokens (`.env.example` only).
- **Persistence & launch**: update every consumer on breaking changes; never overwrite committed session generations; SQLite uses monotonic `SCHEMA_VERSION` ([format status](docs/session-format-status.md), [persistence review](docs/cookbook/reviewing-persistence-type-changes.md)). Supported Node apps boot only via `dsh` profiles ([rule](docs/architecture.md#application-launch)); DeepSeek login and telemetry remain `disabled: true` in `packages/bundle/{base,web-app}/cordis.patch.yml`.

## Layout

- `apps/`: `desktop` (Electron), `desktop-host`, `web` (Vite), `cli` (`dsh`), `plugin-market-generator`
- `packages/avenlo/`: 9 Avenlo domain services (`memory`, `companion`, `knowledge`, `graph`, `explain`, `practice`, `observation`, `pet`, `voice`)
- `packages/client/`: Web/Desktop UI plugins (`ui-avenlo-*`, `ui-chat`, `ui-commands`, `ui-plugin-manager`, etc.; [packages/client/AGENTS.md](packages/client/AGENTS.md))
- `packages/{compaction,guard,mcp,subagent,core,bundle,...}/`: harness runtime & extension seams ([packages/README.md](packages/README.md), [packages/AGENTS.md](packages/AGENTS.md))
- `config/`: Vitest & jscpd configs; `docs/`: specs ([docs/AGENTS.md](docs/AGENTS.md)); `scripts/`: gates & generators; `vendor/` & `native/`: pinned Cordis & native addons

## Commands

```sh
pnpm install                                  # pnpm workspaces (Node ^22.19 || >=24)
pnpm run build                                # build:artifacts (tsc + tsdown + web) + build:check
pnpm run dev:web | start:web | start:desktop  # run Web or Desktop locally
pnpm run typecheck | lint | test              # typecheck, oxlint, unit tests
pnpm run verify-avenlo-invariants             # Avenlo service, desktop, and @Remote invariants
pnpm run doc-sync                             # links, budgets, pairing, type-equiv & catalogs
```

### Run relevant checks locally

- Match verification to the changed surface and report only executed commands; never rerun the full CI matrix unnecessarily ([docs/testing.md](docs/testing.md)).
- Always run `build:check` after `build:artifacts` before claiming a build green. For browser automation needing the in-page directory picker, pass `--patch apps/web/tests/pin-browse-picker.overlay.yml`.
- Fix root causes instead of weakening automated gates (`package.json` / `scripts/run-gates.ts` own the standing gate inventory).

## Conventions

- **Packages & ESM**: workspace packages use `@deepseek-ai/dsh-<name>` (`workspace:*`); vendor is [rescoped](docs/rescope.md) and `private: true`. Use ESM everywhere, package names across packages, `.ts` in relative imports, and keep `src/` separate from built `lib/`.
- **Cordis lifecycle**: register through `ctx.effect()` / `ctx.on()` returning disposers; waterfall listeners must call `next()` ([primer](docs/cordis-primer.md#cordis-waterfall-semantics)). Put new behavior in plugins, not `agent-loop`.
- **Types, boundaries & defaults**: model illegal states out with discriminated unions (`assertNever`) and `Branded<B>` IDs. Validate at external boundaries and trust static types in-process; resolve defaults explicitly in `resolve(request): Spec`, never hidden `?? default` inside `run()`.
- **Model-visible ⟺ logged**: anything sent to a model must be reconstructable from the session log. Deployment tunables live in validated `Config` fields, not hardcoded constants.
- **Errors & docs**: fail loud on misconfiguration; never swallow errors (an empty `catch` must name the error and reason over a single statement). Sync affected READMEs (EN/ZH paired) and JSDoc in the same change; read [docs/defensive-patterns/README.md](docs/defensive-patterns/README.md) before changing lifecycles, concurrency, or subprocesses.

## Skydive & Settings Notes

- Settings UI: [voice](packages/avenlo/voice/src/client/LiveSettings.tsx), [pet](packages/client/ui-avenlo-pet/src/client/PetPage.tsx), [computer control](packages/client/ui-avenlo-observation/src/client/ObservationSettingsPage.tsx), [knowledge](packages/client/ui-avenlo-knowledge/src/client/KnowledgeSettingsPage.tsx) and [memory](packages/client/ui-avenlo-memory/src/client/MemorySettingsPage.tsx). The [Skydive launcher](packages/client/ui-avenlo-observation/src/client/SkydiveLauncher.tsx) lives in the sidebar.
- Skydive links the [voice session](packages/avenlo/voice/src/client/session.ts), [turn policy](packages/avenlo/observation/src/skydive-policy.ts) and [desktop window](apps/desktop/src/skydive-window.ts). Report live audio, model decisions and native input separately. A test that supplies coordinates does not verify model grounding.
- Check [continuous control](packages/avenlo/observation/src/skydive-continuous-driver.ts) and [voice dispatch](packages/avenlo/voice/src/skydive-reflex.ts) together. A single utterance may trigger at most one action path. For visual browser launch, verify the visible interaction and its result separately from any OS URL launch.
- [Streaming captions](packages/client/ui-avenlo-observation/src/client/skydive-preview.ts) feed the web bar and [desktop renderer](apps/desktop/renderer/skydive.js). Interim speech is display-only. Check the first text, final correction, interruption, and chat change independently of task success.
- [Desktop takeover](apps/desktop/src/ghost-spotlight.ts) must acknowledge the host task before desktop input starts. Verify cancellation during permission waits and worker startup. Match DSH `tool/result` to `tool/call` by source sequence and call ID.
- [Control sessions](packages/client/ui-avenlo-observation/src/client/skydive-session.ts) have a dedicated root and an independent approval surface. Only the originating chat, pet or Skydive bar renders that call. Keep the composer call glyph and active orb in the same slot.
- Skydive accepts commands through a live call only. Its caption is read-only. Stop cancels the task and mutes without hanging up, and × ends the call. Ordinary composer text and dictation are independent.
- [Pointer feedback](apps/desktop/src/ghost-spotlight.ts) distinguishes a planned target, a verified Windows cursor position and the target application's response. Only a live readback can undock the pointer from the [cloud](apps/desktop/renderer/skydive.html).
- The [voice cloud](packages/client/ui-primitives/src/voice-cloud.ts) draws the web and desktop animation. Keep its motion separate from the pointer and drag target.
- [Skydive timings](packages/avenlo/voice/src/voice-trace-tracker.ts) separate the first model delta, the action request and backend acknowledgement. Compare response times from the same start event. A prepared tool name or an input acknowledgement alone cannot establish a successful click.
- [Live control](packages/avenlo/voice/src/controller.ts) verifies the current utterance with `currentSkydiveInstruction`. Historical ASR records cannot authorize input. Missing or conflicting post-action evidence stops the queue and automatic continuation.
- The [Freefall line dispatcher](packages/avenlo/observation/src/skydive-line-stream.ts) runs only inside a verified Skydive command. Keep its [license](packages/avenlo/observation/FREEFALL-LICENSE.txt) in the package. Each complete command must pass the existing tool policies. Drop unfinished lines and stale queued actions on interruption.
- For settings changes, exercise the affected sections through Settings & Help → Settings in both themes. Expand optional controls and check unavailable, draft and saved states. Include the voice client tests explicitly since `test:gui` scopes its run to `packages/client` and `packages/host`.
