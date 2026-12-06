---
description: "Avenlo sandboxed interactive explanation widget tool card with offline CSP, theme bridge, and composer draft relay."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-explain

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-client-ui-avenlo-explain` registers `ExplainWidgetCard` on `'tool.call.toolview'` for `'avenlo_explain_widget'`. Settled cards render directly from durable `tool/result` `meta` inside an opaque-origin `<iframe sandbox="allow-scripts">` with a strict offline Content-Security-Policy, live host theme CSS custom property bridging, bounded `ResizeObserver` height adaptation, source inspection/reset controls, and a parent-gated follow-up prompt bridge back into the owning Session's composer.

## Table of Contents

- [Sandbox isolation and composer bridge](#sandbox-isolation-and-composer-bridge)
- [Source reuse](#source-reuse)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="sandbox-isolation-and-composer-bridge"></a>
## Sandbox isolation and composer bridge

Every widget iframe mounts with `sandbox="allow-scripts"` (never `allow-same-origin`) and embeds `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'`. Host `--dsw-alias-*` colors and light/dark appearance changes synchronize into `--avenlo-explain-*` CSS variables on `:root`, while `ResizeObserver` messages clamp card height between 120 px and 720 px.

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
