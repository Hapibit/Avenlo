# AGENTS.md — Avenlo Repository

Desktop AI companion monorepo (`https://github.com/Hapibit/Avenlo`). Overview lives in [README.md](README.md) and [README.en.md](README.en.md); all runtime code, packages, docs, and gates live under `dsh/`.

## Entry Maps

- Runtime, commands, and engineering conventions: [dsh/AGENTS.md](dsh/AGENTS.md).
- Visual tokens & responsive shell contracts: [dsh/DESIGN.md](dsh/DESIGN.md); architecture & 9 Avenlo services: [dsh/docs/architecture.md](dsh/docs/architecture.md), [dsh/docs/subsystems/avenlo-services.md](dsh/docs/subsystems/avenlo-services.md).
- Subtree rules: [dsh/packages/AGENTS.md](dsh/packages/AGENTS.md), [dsh/packages/client/AGENTS.md](dsh/packages/client/AGENTS.md), [dsh/docs/AGENTS.md](dsh/docs/AGENTS.md).
- Settings UI: [voice](dsh/packages/avenlo/voice/src/client/LiveSettings.tsx), [pet](dsh/packages/client/ui-avenlo-pet/src/client/PetPage.tsx), [computer control](dsh/packages/client/ui-avenlo-observation/src/client/ObservationSettingsPage.tsx), [knowledge](dsh/packages/client/ui-avenlo-knowledge/src/client/KnowledgeSettingsPage.tsx) and [memory](dsh/packages/client/ui-avenlo-memory/src/client/MemorySettingsPage.tsx). The [Skydive launcher](dsh/packages/client/ui-avenlo-observation/src/client/SkydiveLauncher.tsx) lives in the sidebar.

- Skydive links the [voice session](dsh/packages/avenlo/voice/src/client/session.ts), [turn policy](dsh/packages/avenlo/observation/src/skydive-policy.ts) and [desktop window](dsh/apps/desktop/src/skydive-window.ts). Report live audio, model decisions and native input separately. A test that supplies coordinates does not verify model grounding.
- Check [continuous control](dsh/packages/avenlo/observation/src/skydive-continuous-driver.ts) and [voice dispatch](dsh/packages/avenlo/voice/src/skydive-reflex.ts) together. A single utterance may trigger at most one action path. For visual browser launch, verify the visible interaction and its result separately from any OS URL launch.
- [Streaming captions](dsh/packages/client/ui-avenlo-observation/src/client/skydive-preview.ts) feed the web bar and [desktop renderer](dsh/apps/desktop/renderer/skydive.js). Interim speech is display-only. Check the first text, final correction, interruption, and chat change independently of task success.
- [Desktop takeover](dsh/apps/desktop/src/ghost-spotlight.ts) must acknowledge the host task before desktop input starts. Verify cancellation during permission waits and worker startup. Match DSH `tool/result` to `tool/call` by source sequence and call ID.
- [Control sessions](dsh/packages/client/ui-avenlo-observation/src/client/skydive-session.ts) have a dedicated root and an independent approval surface. Ordinary chat and pet voice calls synchronize state and controls bidirectionally while Skydive keeps its dedicated control surface. Keep the composer call glyph and active orb in the same slot.
- Skydive accepts commands through a live call only. Its caption is read-only. Stop cancels the task and mutes without hanging up, and × ends the call. Ordinary composer text and dictation are independent.
- [Pointer feedback](dsh/apps/desktop/src/ghost-spotlight.ts) distinguishes a planned target, a verified Windows cursor position and the target application's response. Only a live readback can undock the pointer from the [cloud](dsh/apps/desktop/renderer/skydive.html).
- The [voice cloud](dsh/packages/client/ui-primitives/src/voice-cloud.ts) draws the web and desktop animation. Keep its motion separate from the pointer and drag target.
- [Skydive timings](dsh/packages/avenlo/voice/src/voice-trace-tracker.ts) separate the first model delta, the action request and backend acknowledgement. Compare response times from the same start event. A prepared tool name or an input acknowledgement alone cannot establish a successful click.
- [Live control](dsh/packages/avenlo/voice/src/controller.ts) verifies the current utterance with `currentSkydiveInstruction`. Historical ASR records cannot authorize input. Missing or conflicting post-action evidence stops the queue and automatic continuation.
- The [Freefall line dispatcher](dsh/packages/avenlo/observation/src/skydive-line-stream.ts) runs only inside a verified Skydive command. Keep its [license](dsh/packages/avenlo/observation/FREEFALL-LICENSE.txt) in the package. Each complete command must pass the existing tool policies. Drop unfinished lines and stale queued actions on interruption.

## Hard Boundaries

- **Protected zones**: never edit or delete `dsh/packages/core/*`, `dsh/pnpm-lock.yaml`, `dsh/pnpm-workspace.yaml`, `dsh/docs/assets/showcase/*`, or user data under `~/.dsh`.
- **Git boundary**: outer repo (`origin = Hapibit/Avenlo`) tracks `dsh/` as regular files. Never run `git commit`, `git push`, or `git merge` without explicit user approval, and never push from nested `dsh/.git` (upstream `deepseek-ai/deepseek-harness`).
- **Credentials & hygiene**: never read, print, or commit `.env`, keys, tokens, cookies, or private keys (`.env.example` only); stop temporary servers/background processes when done and report only executed verification outputs.

## Quick Commands (run inside `dsh/`)

```sh
pnpm install --frozen-lockfile                # Node ^22.19.0 || >=24.0.0, pnpm@11.28.5
pnpm run build                                # build:artifacts + build:check
pnpm run dev:web | start:web | start:desktop  # local Web or Electron Desktop launch
```

For settings changes, exercise the affected sections through Settings & Help → Settings in both themes. Expand optional controls and check unavailable, draft and saved states. Include the voice client tests explicitly since `test:gui` scopes its run to `packages/client` and `packages/host`.
