---
description: "Avenlo local sidebar launcher providing Settings, API key onboarding, Help, offline clipboard Feedback, and About Avenlo."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-support

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-client-ui-avenlo-support` registers `SupportMenu` onto the `'settings.launcher'` slot in `packages/client/ui-settings`, replacing the disabled DeepSeek account launcher with a strictly local menu. Users can open Settings, jump to official DeepSeek API Key onboarding, inspect Help guidance, copy local feedback with optional diagnostic metadata, or view About Avenlo attribution without outbound network requests.

## Table of Contents

- [Sidebar launcher and local dialogs](#sidebar-launcher-and-local-dialogs)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="sidebar-launcher-and-local-dialogs"></a>
## Sidebar launcher and local dialogs

`apply(ctx)` registers the `'avenlo.support'` bilingual dictionary (`zh` source of truth and complete `en` counterpart) and injects `SupportMenu` into `'settings.launcher'`. The sidebar button opens an upward `Menu` (`side="top" portal autoFocus`) containing five ordered items: **Settings** (displaying `settingsShortcut` when bound and returning focus to the trigger before calling `openSettings()`), **Configure API Key** (calling `openOnboarding('deepseek-official')`), **Help**, **Feedback**, and **About Avenlo**.

The Help dialog covers first-run API Key configuration with a one-click button to reopen `deepseek-official` onboarding, the active Settings shortcut when bound, and a local-only storage notice. The Feedback dialog pairs a text box with an opt-out diagnostic checkbox (client version, `navigator.userAgent`, physical screen size with DPR, and active locale) and copies the assembled text to `navigator.clipboard.writeText(...)` without calling `fetch` or `window.open`. The About dialog displays the `Avenlo` title, version, tagline, MIT attribution for DeepSeek Harness, and local privacy statement.

-----

<a id="model-experience"></a>
## Model Experience

### Local support launcher

#### What the model sees

`SupportMenu` occupies `'settings.launcher'` in the browser shell and renders only local dialogs and clipboard text; it adds no system prompts, tool schemas, or Session events.

#### Token effect

Zero token impact in all conversations and presets.

#### KV Cache effect

Opening menu items, copying feedback diagnostics, or viewing Help/About never touches Session history or prompt prefixes.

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
