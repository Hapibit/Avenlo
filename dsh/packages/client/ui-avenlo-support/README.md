---
description: "Avenlo local sidebar launcher providing Settings, Help, offline clipboard Feedback, and About Avenlo."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-support

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-client-ui-avenlo-support` registers `SupportMenu` onto the `'settings.launcher'` slot in `packages/client/ui-settings`, replacing the disabled DeepSeek account launcher with a strictly local menu. Users can open Settings, jump to model API key onboarding from Help, inspect guidance, copy local feedback with optional diagnostic metadata, or view About Avenlo attribution without outbound network requests.

## Table of Contents

- [Sidebar launcher and local dialogs](#sidebar-launcher-and-local-dialogs)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="sidebar-launcher-and-local-dialogs"></a>
## Sidebar launcher and local dialogs

`apply(ctx)` registers the `'avenlo.support'` bilingual dictionary (`zh` source of truth and complete `en` counterpart) and injects `SupportMenu` into `'settings.launcher'`. The sidebar button opens an upward `Menu` (`side="top" portal autoFocus`) containing four ordered items: **Settings** (displaying `settingsShortcut` when bound and returning focus to the trigger before calling `openSettings()`), **Help**, **Feedback**, and **About Avenlo**.

The Help dialog covers first-run API Key configuration with a one-click button to open `'models'` onboarding, the active Settings shortcut when bound, and a local-only storage notice. The Feedback dialog pairs a text box with an opt-out diagnostic checkbox (client version, `navigator.userAgent`, physical screen size with DPR, and active locale) and copies the assembled text to `navigator.clipboard.writeText(...)` without calling `fetch` or `window.open`. The About dialog displays the `Avenlo` title, version, tagline, MIT attribution for DeepSeek Harness, and local privacy statement.

-----

<a id="model-experience"></a>
## Model Experience

None, as `SupportMenu` occupies `'settings.launcher'` in the browser shell and renders only local dialogs and clipboard text without adding system prompts, tool schemas, or Session events.

#### KV Cache effect

None; opening menu items, copying feedback diagnostics, or viewing Help and About never touches Session history or prompt prefixes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Clipboard-only feedback submission** — feedback text and optional local diagnostics are copied to the user's clipboard for manual sharing; no automatic upload endpoint or external form redirect is included by design.
- **Settings shortcut display follows shell props** — the Help modal renders the Settings shortcut section only when the settings shell passes a bound `settingsShortcut`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
