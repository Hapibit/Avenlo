---
description: "The avenlo package group: private Avenlo Host product services, tools, and voice/graph integrations over official DSH interfaces."
kind: "package-group"
---

# avenlo/ — Avenlo product packages

English | [中文](README.zh.md)

## Summary

The `avenlo/` group delivers Avenlo's companion, memory, desktop pet, workspace knowledge, computer observation, interactive explanation, practice boundary, graph co-editing, QQ companion channel, and realtime voice capabilities over official DSH interfaces. Each package owns its local persistence, model tools, and authenticated user Remotes without introducing an alternative agent loop or shared Core service. Read [Core](../../docs/subsystems/core.md) and [system prompt](../../docs/subsystems/system-prompt.md) for the host interfaces, then open individual package READMEs for configuration and contracts.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

Each direct package below owns one capability domain; browser UI counterparts live under [client packages](../client/README.md).

| Package | Role |
|---|---|
| [`companion`](companion/README.md) | Global persona, simulated mood/physiology, lifestyle tasks, and root-Session expression posture |
| [`explain`](explain/README.md) | Interactive offline HTML explanation widget tool persisted in `tool/result` metadata |
| [`graph`](graph/README.md) | Workspace `.graph.json` file tools, atomic write sync, and root-Session `avenlo-graph-selection` state |
| [`knowledge`](knowledge/README.md) | Workspace-folder document parsing (PDF text layer, OOXML, CSV/TSV, Markdown/code), BM25 retrieval, and page/line citations outside `pluginState` |
| [`memory`](memory/README.md) | Scoped memory, in-turn evolution, bounded recent notes, and memory-book operations |
| [`observation`](observation/README.md) | Split `observe` vs `control` desktop consent, read-only window/screen capture, and session-scoped `avenlo-observation` state |
| [`pet`](pet/README.md) | Session-bound pet actions, owner-controlled appearance growth, and confirmed renderer state; persona and memory stay with their existing owners |
| [`practice`](practice/README.md) | Optional session-scoped practice boundary guard with root-to-subagent inheritance and `avenlo-practice` state projection |
| [`qq`](qq/README.md) | OneBot v11 WebSocket QQ companion channel with 3-tier MemoryLens isolation, 4-engine cloud TTS and `24 kHz` SILK voice bars, borderless stickers, vision fallback, and read-only idle video surfing |
| [`voice`](voice/README.md) | Aliyun DashScope realtime voice bundle, bound-Session delegation/ASR-TTS handoffs, and voice audition disk cache |

<a id="related-documentation"></a>
## Related documentation

- [Avenlo product services](../../docs/subsystems/avenlo-services.md) — generated Host UI Cordis Remote surface for pet, companion, and memory.
- [Core subsystem](../../docs/subsystems/core.md) — underlying Agent, context, and lifecycle interfaces.
- [System prompt subsystem](../../docs/subsystems/system-prompt.md) — runtime-context and system-prompt assembly.
- [Tools subsystem](../../docs/subsystems/tools.md) — tool registration, Plan Mode gating, and monotonic tool guards.

<a id="dev-note"></a>
## Dev Note

None.
