---
description: "Browser approval UI that answers Host permission requests through the scoped interaction path."
kind: "package-reference"
---
# @deepseek-ai/dsh-client-ui-approval

English | [中文](README.zh.md)

## Summary

Browser approval presentation over the Agent-scoped Remote Event waterfall. The plugin publishes each pending request through `ctx.uiSession`, takes over the Conversation composer, optionally renders correlated Tool detail, and returns the user's decision to the waiting Host request. Use it when a browser must collect approval for a waiting Host operation.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

`ApprovalPanel` presents three decision controls — **Allow once** (`'allowed-once'`), **Always allow similar in session** (`'allowed-session'`, session-scoped allowlist), and **Reject** (`'rejected'`) — alongside an optional **Rejection guidance** text input (`.feedbackInput`). While the guidance field is non-empty, the reject button relabels to **Reject with guidance** and submits `{ outcome: 'rejected', feedback }` (including on an unmodified Enter inside the input outside IME composition, or on Escape from the detail region). Focus the approval detail region to approve once (`'allowed-once'`) with Enter or reject with Escape. The mounted plugin reserves both keys against editable shortcuts. Enter on a focused action button retains that button's native action. Input controls and IME candidates keep their own keys. Keyboard and pointer actions share one pending-request lock; a withdrawn or replaced request cannot accept another answer, and an earlier failed answer cannot unlock its replacement.

<a id="model-experience"></a>
## Model Experience

None, as this package presents approval requests in the browser and registers nothing model-facing.

#### KV Cache effect

None; approval request and response rendering does not alter a model request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The panel exposes single-request and session-scoped decisions only** — it supports allow-once (`'allowed-once'`), session allowlisting for similar operations (`'allowed-session'`), and rejection with optional guidance (`'rejected'` or `{ outcome: 'rejected', feedback }`); persistent cross-session permission policy remains owned by Host-side approval packages. Requester-supplied localized presentation copy follows the UI language without changing the audit reason or translating model-generated text.


<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
