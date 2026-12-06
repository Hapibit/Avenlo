---
description: "Avenlo realtime voice bundle connecting a bound DSH Session to Aliyun DashScope WebSocket Omni or ASR+TTS speech with audition caching."
kind: "package-bundle"
---

# @deepseek-ai/dsh-avenlo-voice

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-avenlo-voice` connects a bound DSH Session to Aliyun DashScope WebSocket realtime voice (Omni `qwen3.8-omni-flash-realtime`, or `asr-tts` via `qwen-audio-3.1-asr-flash-streaming` and `cosyvoice-v3-flash`) through `Ctrl+Shift+L`, `Cmd+Shift+L`, `/live`, or the Composer button. Codex OAuth and WebRTC signaling are completely removed, and the package uses the `avenlo-voice` identity with transparent credential/preference migration and read-only compatibility for legacy `dsh-livevoice` session log entries. Curated Omni/TTS voices, custom enrollment, disk-cached WAV audition previews, and companion silence suppression are included; `@deepseek-ai/dsh-web-app` mounts this package for Web and Desktop.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Open voice from the Composer **Live** button, `Ctrl+Shift+L` (`Cmd+Shift+L` on macOS), or `/live`. Press `Esc` outside inputs and open modals to end the call, or press `Space` while the live bar is focused to mute.

A call uses the selected main conversation. When an authenticated owner calls from an unarchived conversation, the Host can resume its Agent through the Session controller. If the conversation is unavailable, open an available main conversation and retry.

### Install into a profile

[`@deepseek-ai/dsh-base`](../../bundle/base/README.md) already includes the `avenlo-voice` row, so base-backed profiles mount it automatically. For a custom profile, install or remove this bundle layer via `dsh plugin`:

```text
dsh plugin --profile <name> add @deepseek-ai/dsh-avenlo-voice
dsh plugin --profile <name> remove @deepseek-ai/dsh-avenlo-voice
```

Reconciliation activates [`cordis.patch.yml`](cordis.patch.yml), which inserts the `avenlo-voice` plugin row. Deployment configuration supports two fields (`Config`), documented exhaustively in the [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-avenlo-voice):

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Enables or disables the Host voice plugin at startup |
| `voice` | `'Tina'` | Default Aliyun Omni voice identifier when settings omit one |

### What you get

The Host checks the dedicated voice credential `avenlo-voice/aliyun` first. On official Model Studio endpoints it can then use the named `DASHSCOPE_API_KEY` credential stored through model settings. The process environment provides a fallback. Provider settings live at `$DSH_HOME/avenlo-voice/config.json`. Existing `dsh-livevoice/aliyun` credentials and `dsh-livevoice.voice` browser preferences migrate to the new names. Old Session handoff entries remain readable.

Calls default to **Streaming ASR** (`asr-tts`, `qwen-audio-3.1-asr-flash-streaming`). **Omni recognition** (`omni`) uses the saved Qwen-Omni realtime connection to transcribe speech. Both modes submit final transcripts to the bound DSH Session as `{ kind: 'user', form: 'voice-final' }`. The Session decides the answer and calls any needed tools. After the turn completes, CosyVoice v3 Flash reads the labelled spoken answer once. A plain short reply is eligible in full. For an unlabelled long reply, the same Session model can select from numbered sentences taken from the completed answer through one tool-free request. If the Host cannot verify the selection, the call displays a text-only notice. The full answer and citations stay in the conversation.

The Host commits the combined transcript after `turnSettleMs` of quiet following a final segment. An open continuation can extend the wait with fresh recognition or audible microphone activity. If the microphone detects resumed speech before Omni reports it, the Host waits up to `turnContinuationMs` for the remote signal or final transcript. Closing the call discards pending input. Speaking again clears queued playback and cancels pending synthesis. When an earlier turn ends late, its result stays in the conversation.

The voice catalog exposes curated Omni voices (`Tina` default), CosyVoice v3 Flash voices (`longanhuan_v3` in Beijing and `longanhuan` in Singapore by default), and custom cloning and design via `POST /plugins/avenlo-voice/voices`. For `POST /plugins/avenlo-voice/voices/preview`, the Host caches 24 kHz WAV auditions under `$DSH_HOME/avenlo-voice/previews/<kind>/`. An opaque filename scopes each audition to the effective endpoint, region, workspace, synthesis model, credential and voice. Older cache files stay eligible for normal cache eviction. If Bailian rejects a WebSocket handshake with HTTP 401 or 403, settings prompt the user to check the API key and region.

When `avenloCompanion` requests proactive silence (`silent`, `muted`, or `proactivity === 0`), proactive speech and `ctx.avenloReminderSpeech.synthesize` are suppressed while UI transcripts continue; a user-initiated call is muted only by explicit `silent` / `muted`, so `proactivity === 0` still speaks. On macOS desktop builds missing `com.apple.security.device.audio-input`, recovery UI links to Privacy & Security settings and runs a local-only microphone check without connecting to any model.

Remove cloned Omni voices from the local catalog in settings after confirming the selection. A saved removal clears the matching default voice, and failed edits leave the saved catalog in place. Card previews and design samples share one playback slot.

The renderer uses the same audio context for the call click and the active peer. If the browser suspends it, **Resume audio** resumes the current context. When automatic preview playback is blocked, use the visible audio controls. The settings page remembers the last verified TTS approval for the connection, while the Host rechecks a custom voice when selecting or using it.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The Composer uses a compact control bar for live and failed calls. An unchecked custom narration voice exposes its status refresh on its own card. Playback and selection become available after Alibaba Cloud reports the voice is ready.

<details>
<summary>Implementation internals — click to expand</summary>

This section outlines the Host/Client architecture and Aliyun transport wiring; observable usage and limits live in [Use this package](#use-this-package).

### Design concept

[`apply`](src/index.ts) registers `avenloReminderSpeech`, `LiveCallRegistry`, the `/live` slash command, and `/plugins/avenlo-voice/*` Host WebServer routes (`status`, `settings`, `voices`, `voices/preview`, `microphone-settings`, `calls`, `events`, `audio` WebSocket upgrade, `stop`, and `cancel`). `LiveCallRegistry` serializes `start` and `closeAll` calls for single-call exclusivity, opens a disposable session-scoped `avenlo-voice` `pluginState` domain (`maxBytes: 4096`), and streams 16 kHz inbound / 24 kHz outbound PCM16 audio over `/plugins/avenlo-voice/audio`. The browser entry (`./client`) registers `ctx.avenloVoice`, keyboard guards, settings UI, and conversation dock/chip/command views.

### Source map

| File | Role |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | Profile bundle layer inserting the `avenlo-voice` Host row |
| [`src/index.ts`](src/index.ts) | Plugin entry (`avenlo-voice`), `Config` schema, `avenloReminderSpeech`, and `/live` command |
| [`src/controller.ts`](src/controller.ts) | `LiveCallRegistry`, `avenlo-voice` `pluginState` domain, Session voice input and playback of completed replies |
| [`src/routes.ts`](src/routes.ts) | Local `/plugins/avenlo-voice/*` HTTP, SSE, and exact audio WebSocket routes requiring an authenticated owner |
| [`src/settings.ts`](src/settings.ts) | `$DSH_HOME/avenlo-voice/config.json` atomic persistence and `dsh-livevoice/aliyun` key migration |
| [`src/aliyun/preview.ts`](src/aliyun/preview.ts) | Safe preview validation and disk-cached 24 kHz WAV synthesis under `$DSH_HOME/avenlo-voice/previews/` |
| [`src/prompts.ts`](src/prompts.ts) | Voice system template (`LIVE_INSTRUCTIONS_TEMPLATE`) and `"Agent Final Message"` wrapper |
| [`src/client/index.tsx`](src/client/index.tsx) | Client plugin (`avenlo-voice-client`), `ctx.avenloVoice`, slots, and `Ctrl+Shift+L` / `Esc` / `Space` guards |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these adjacent documents for host credentials, bundle layering, and session message handling.

- [Avenlo package group](../README.md) — overview of sibling Avenlo server packages.
- [Base bundle](../../bundle/base/README.md) — default profile composition that includes `avenlo-voice`.
- [Configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-avenlo-voice) — generated `Config` type and defaults.
- [Credentials subsystem](../../../docs/subsystems/credentials.md) — Host credential storage used for `avenlo-voice/aliyun`.
- [Session subsystem](../../../docs/subsystems/session.md) — bound Session inbox, steering, followup, and event log semantics.

-----

<a id="model-experience"></a>
## Model Experience

### Bound Session state and voice inputs

#### What the model sees

During an active call, the bound DSH Session receives `{ active: true, provider: 'aliyun', phase, sessionId, mode: 'session-owned', spokenGuidance }` in the session-scoped `avenlo-voice` domain inside `<current_plugin_state>` (at most 4096 bytes). Final transcripts carry `{ kind: 'user', form: 'voice-final', callToken, transcriptId }`. Older histories can also contain `avenlo-voice` and `dsh-livevoice` handoffs.

#### Token effect

The plugin adds zero tools and zero system-prompt sections to the bound DSH Agent. Active calls add only the bounded `avenlo-voice` JSON state (at most 4096 bytes) plus ordinary `user-voice` user messages.

#### KV Cache effect

The package never rewrites `system/message` on the DSH Session. Phase updates replace only `<current_plugin_state>` in `runtime-context` and clear completely on call close or plugin unload; voice messages append sequentially to Session history.

### External Aliyun Omni realtime session

#### What the model sees

For **Omni recognition**, the external WebSocket receives microphone audio and a text-only session configuration enabling input transcription. The Host discards automatic responses and asks DashScope to cancel them. **Streaming ASR** sends microphone audio to `qwen-audio-3.1-asr-flash-streaming`. Both modes send the short Session answer to `cosyvoice-v3-flash` for synthesis. Saved Omni voice selections remain available for auditions and custom voice management.

#### Token effect

DashScope meters the audio services separately. Only the final input transcript enters the bound DSH Session's context.

#### KV Cache effect

Independent of the bound DSH Session's LLM request prefix. Each Omni call waits for `session.created`, sends `session.update`, and waits for `session.updated` before sending realtime audio. Omni voice previews follow the same handshake and request audio from a text prompt.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These constraints define current licensing, transport, and operational boundaries of `@deepseek-ai/dsh-avenlo-voice`.

- **Upstream licensing restriction (`private: true`)** — upstream `aa2246740/dsh-livevoice` ships without a `LICENSE` file or `license` field; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for local-development and redistribution restrictions requiring upstream license confirmation or clean-room replacement before external distribution.
- **Single active call per Host and Aliyun-only transport** — `LiveCallRegistry` allows one active call per Host (starting a new call closes existing calls), requires an active bound DSH Session Agent, and supports only Aliyun DashScope WebSocket (`omni` or `asr-tts`); Codex OAuth and WebRTC signaling have been removed.
- Live calls, voice enrollment and audition require a DashScope API key. Qwen 3.8 Omni uses the workspace host. ASR and TTS synthesis use the shared endpoint for the selected region, with the workspace selector on custom narration requests when configured. Audition synthesis has a 25-second deadline, and custom TTS status queries have a six-second network timeout. Each audition cache directory keeps up to 64 WAV files and 32 MiB.
- **Audio devices, entitlements, and live DashScope acceptance stay separate** — Web Audio capture/playback, macOS microphone entitlements, Windows packaging, and real Aliyun WebSocket round-trips require live credentials and desktop/browser verification outside unit tests.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
