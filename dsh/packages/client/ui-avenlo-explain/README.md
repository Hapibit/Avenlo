---
description: "Avenlo sandboxed interactive explanation widget tool card with offline CSP, theme bridge, and composer draft relay."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-explain

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-client-ui-avenlo-explain` promotes `ExplainWidgetCard` onto `'conversation.chat.node'` (key `'avenlo-explain'` via `registerExplainConversationNode`) and registers the compact 1-line `ExplainToolRow` receipt on `'tool.call.toolview'` (key `'avenlo_explain_widget'`). Settled cards render directly from durable `tool/result` `meta` inside an opaque-origin `<iframe sandbox="allow-scripts">` managed by an LRU keep-alive pool (`frame-pool.ts`), with a strict offline Content-Security-Policy, live host theme CSS custom property bridging, bounded `ResizeObserver` height adaptation, standalone offline HTML5 export (`export-standalone.ts`), graph distillation events (`EXPLAIN_DISTILL_GRAPH_EVENT`), source inspection/reset controls, and a parent-gated follow-up prompt bridge back into the owning Session's composer.

## Table of Contents

- [Sandbox isolation and composer bridge](#sandbox-isolation-and-composer-bridge)
- [Source reuse](#source-reuse)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="sandbox-isolation-and-composer-bridge"></a>
## Sandbox isolation and composer bridge

Give feedback or ask a follow-up directly in the footer. **More** opens the graph and practice actions in both inline and full-screen views.

Every widget iframe mounts with `sandbox="allow-scripts"` (never `allow-same-origin`) and embeds `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'`. Host `--dsw-alias-*` colors and light/dark appearance changes synchronize into `--avenlo-explain-*` CSS variables on `:root`, while `ResizeObserver` messages clamp card height between `MIN_FRAME_HEIGHT_PX` (120 px) and `MAX_FRAME_HEIGHT_PX` (960 px).

`frame-pool.ts` (`ExplainFrameLruPool` / `explainFramePool`) bounds concurrently mounted `<iframe srcDoc>` instances (`MAX_ACTIVE_FRAMES_PER_SESSION = 4`, `MAX_ACTIVE_FRAMES_GLOBAL = 10`) using an intersection preload margin (`EXPLAIN_VIEWPORT_ROOT_MARGIN = '400px 0px'`); frames currently in viewport or pinned in fullscreen lab mode are never evicted, while cold offscreen unpinned frames transition into height-preserved sleep mode. `explain-card-runtime.ts` owns the shared `ExplainStateSnapshotStore`, prompt/reaction rate gates, quick-breakdown follow-up modes (`counterexample`, `trace`, `analogy`), bidirectional companion teaching-style synchronization (`EXPLAIN_TEACHING_STYLE_CHANGED_EVENT`), validated exploration reaction broadcasting (`'avenlo/explain-reaction'`), and graph-distillation events (`EXPLAIN_DISTILL_GRAPH_EVENT` = `'avenlo-explain:distill-graph'` and `EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT` = `'avenlo-explain:distill-graph-clear'`) consumed by the right-side graph workbench. `export-standalone.ts` provides pure standalone offline HTML5 export (`buildStandaloneExplainHtml`, `downloadStandaloneExplainHtml` with Windows-safe `buildExplainExportFilename` sanitizing reserved device names and falling back to `avenlo-explainer.html`, preserving the exact offline CSP, theme tokens, math runtime, and optional initial state snapshot) alongside clipboard source copying (`copyExplainWidgetSource`).

Inside the frame, `window.avenloExplain.fillPrompt(text)` and `window.avenloExplain.sendPrompt(text)` post requests to the parent window. The parent verifies `event.source === iframe.contentWindow`, correlation token matching, 2000-character length bounds, and a 300 ms rate gate. `fillPrompt` stages text directly into the current `sessionId`'s `conversation` draft (`setDraft`), appending behind a blank line whenever an unsent user draft already exists so user input is never overwritten; `sendPrompt` opens an in-card confirmation bar showing the prompt preview alongside **Send** (`sessions.using` prompt dispatch, falling back to composer submission when unavailable), **Put in draft**, and **Cancel** actions. Host theme toggles synchronize updated `--avenlo-explain-*` CSS variables and `data-ds-dark-theme` via `avenlo-explain-theme` `postMessage` without reloading the iframe. Users can inspect raw HTML source or reset the widget state with one click.

-----

<a id="source-reuse"></a>
## Source reuse

The sandboxed toolview layout, theme bridge, and parent-side composer draft gate adapt patterns from [`@nagi-ovo/dsh-visualize`](https://github.com/Nagi-ovo/dsh-visualize) (`0.1.9`, BSD-3-Clause); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

-----

<a id="model-experience"></a>
## Model Experience

### Interactive follow-up drafting

#### What the model sees

The client card renders recorded `tool/result` `meta` without issuing background model calls; follow-up prompts staged via `window.avenloExplain` enter the Session composer as plain user drafts and reach the model only after the human reviews and submits them.

#### Token effect

Zero automatic token overhead; user-submitted follow-ups carry only the concise text drafted into the composer.

#### KV Cache effect

Rendering, inspecting source, resetting a widget, or staging a composer draft mutates no logged Session events and preserves the KV cache prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Human-confirmed submission** — `fillPrompt` stages text into the owning Session's composer draft (appending if non-empty), and `sendPrompt` displays an explicit Send / Put in draft / Cancel confirmation bar rather than auto-submitting turns without user confirmation.
- **Ephemeral in-frame state across reloads** — interactive slider or stepper positions inside a widget survive live host light/dark theme switches without iframe remount, and reset when clicking Reset widget or reloading the page.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
