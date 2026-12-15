---
description: "Avenlo realtime voice bundle connecting a bound DSH Session to Aliyun DashScope or OpenAI-compatible speech, free Edge/SAPI broadcast fallbacks, and audition/broadcast caching."
kind: "package-bundle"
---

# @deepseek-ai/dsh-avenlo-voice

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-avenlo-voice` connects a bound DSH Session to realtime voice via Aliyun DashScope WebSocket (`qwen3.8-omni-flash-realtime` or `asr-tts`) or OpenAI-compatible ASR/TTS HTTP endpoints via `Ctrl+Shift+L`, `Cmd+Shift+L`, `/live`, or the Composer button. For reminder and pet broadcasts (`avenloReminderSpeech`), it provides zero-key Edge Neural TTS and Windows SAPI fallbacks backed by two-tier PCM caching. Under the `avenlo-voice` identity (read-only compatible with legacy `dsh-livevoice` logs), it includes curated/custom voices, microphone testing, post-hangup precipitation, WAV audition caching, and silence suppression; `@deepseek-ai/dsh-web-app` mounts it for Web and Desktop.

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

Reconciliation activates [`cordis.patch.yml`](cordis.patch.yml), which inserts the `avenlo-voice` plugin row. Deployment configuration supports four fields (`Config`), documented exhaustively in the [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-avenlo-voice):

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Enables or disables the Host voice plugin at startup |
| `voice` | `'Tina'` | Default Aliyun Omni voice identifier when settings omit one |
| `turnSettleMs` | `300` | Quiet settle window in milliseconds (`0..1000`) after a final ASR segment before committing the combined transcript |
| `turnContinuationMs` | `3000` | Maximum wait in milliseconds (`1000..15000`) for a remote continuation signal or final transcript after local speech resumes |

### What you get

Voice settings show the connection first, followed by the available voice catalogs and the microphone test. Saving an API key keeps these sections in place.

The Host checks the dedicated voice credential `avenlo-voice/aliyun` first. On official Model Studio endpoints it can then use the named `DASHSCOPE_API_KEY` credential stored through model settings. The process environment provides a fallback. Provider settings live at `$DSH_HOME/avenlo-voice/config.json`. Existing `dsh-livevoice/aliyun` credentials and `dsh-livevoice.voice` browser preferences migrate to the new names. Old Session handoff entries remain readable.

Calls support Aliyun DashScope **Streaming ASR** (`asr-tts`, default, `qwen-audio-3.1-asr-flash-streaming`), Aliyun **Omni recognition** (`omni`, Qwen-Omni realtime connection), and **OpenAI-compatible** local/remote HTTP ASR+TTS (`src/provider/openai-compatible.ts`, using RMS VAD over 16 kHz PCM16 frames, `/audio/transcriptions`, and `/audio/speech` with loopback keyless or HTTPS API-key support). All providers submit final transcripts to the bound DSH Session as `{ kind: 'user', form: 'voice-final' }` and render spoken timeline rows via the `avenlo-voice-hear` (`/hear`, `LiveHear`) and `avenlo-voice` (`/say`, `LiveSay`) command views on `conversation.chat.commandview` alongside the `/live` slash command. The Session decides the answer and calls any needed tools. After the turn completes, the configured TTS provider reads the labelled `<spoken>` answer once. A plain short reply is eligible in full. For an unlabelled long reply, the same Session model can select from numbered sentences taken from the completed answer through one tool-free request. If the Host cannot verify the selection, the call displays a text-only notice. The full answer and citations stay in the conversation.

On hangup, `precipitateVoiceCallOnHangup` (`src/hangup-precipitation.ts`) extracts bounded, secret-filtered exchanges and oral commitments from finalized spoken lines and forwards them non-blockingly to mounted memory/companion cue pipelines. For `avenloReminderSpeech` reminder and pet broadcasts, when cloud TTS is unconfigured or unavailable, the Host falls back to free Microsoft Edge Neural TTS (`src/edge-whale-tts.ts`, `zh-CN-XiaoyiNeural` streamed to 24 kHz mono PCM16) and on Windows to a persistent local `System.Speech` SAPI helper (`src/local-sapi-tts.ts`), with two-tier memory + HMAC-SHA256 disk PCM caching (`src/broadcast-cache.ts`, up to 24 entries / 8 MiB in memory and 32 files / 16 MiB under `$DSH_HOME/avenlo-voice/broadcast-cache`, clearable via `POST /plugins/avenlo-voice/cache/clear`).

The Host commits the combined transcript after `turnSettleMs` of quiet following a final segment. An open continuation can extend the wait with fresh recognition or audible microphone activity. If the microphone detects resumed speech before Omni reports it, the Host waits up to `turnContinuationMs` for the remote signal or final transcript. Closing the call discards pending input. Speaking again clears queued playback and cancels pending synthesis. When an earlier turn ends late, its result stays in the conversation.

The voice catalog exposes curated Omni voices (`Tina` default), CosyVoice v3 Flash voices (`longanhuan_v3` in Beijing and `longanhuan` in Singapore by default), and custom cloning and design drawers (`LiveVoiceCloneDrawer.tsx`: `LiveOmniCloneDrawer` and `LiveTtsStudioDrawer`, validating mono `<= 60 s` / `<= 10 MiB` audio before calling `POST /plugins/avenlo-voice/voices`). Voice Settings also mounts `LiveMicrophoneTester` (`src/client/LiveMicrophoneTester.tsx`) for local Web Audio `getUserMedia` + `AnalyserNode` RMS/peak volume testing with a 3-second silence warning and privacy-settings shortcut. For `POST /plugins/avenlo-voice/voices/preview`, the Host caches 24 kHz WAV auditions under `$DSH_HOME/avenlo-voice/previews/<kind>/`. An opaque filename scopes each audition to the effective endpoint, region, workspace, synthesis model, credential and voice. Older cache files stay eligible for normal cache eviction. If Bailian rejects a WebSocket handshake with HTTP 401 or 403, settings prompt the user to check the API key and region.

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

[`apply`](src/index.ts) registers `avenloReminderSpeech`, `avenloVoicePresence` (`hasActiveCall`, `activeCallCount`, and in-memory 24h TTL `verifiedAsrTextForMessage` verification), `avenloVoiceAsr` (single-utterance 16 kHz mono PCM16 `transcribe` for pet voice replies using either OpenAI-compatible or Aliyun ASR without opening a live call), `LiveCallRegistry`, the `/live` slash command, and `/plugins/avenlo-voice/*` Host WebServer routes (`status`, `settings`, `cache/clear`, `voices`, `voices/preview`, `local-discovery`, `microphone-settings`, `calls`, `events`, `audio` WebSocket upgrade, `stop`, and `cancel`). `LiveCallRegistry` serializes `start` and `closeAll` calls for single-call exclusivity, opens a disposable session-scoped `avenlo-voice` `pluginState` domain (`maxBytes: 4096`), and streams 16 kHz inbound / 24 kHz outbound PCM16 audio over `/plugins/avenlo-voice/audio`. The browser entry (`./client`) provides `ctx.avenloVoice` (`LiveVoiceControl` with `sessionOf`, `activeSessionId`, `setPushToTalk`, `recordUtterance`, `panicStopLocal`, `stopFence`, `activity`, `subscribeActivity`) and `composerVoiceControls`, keyboard guards, settings UI (`LiveMicrophoneTester`, `LiveVoiceCloneDrawer`), and conversation dock/chip and `/hear` (`LiveHear`, `avenlo-voice-hear`) / `/say` (`LiveSay`, `avenlo-voice`) command views.

### Source map

| File | Role |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | Profile bundle layer inserting the `avenlo-voice` Host row |
| [`src/index.ts`](src/index.ts) | Plugin entry (`avenlo-voice`), 4-field `Config` schema, `avenloReminderSpeech`, `avenloVoicePresence`, `avenloVoiceAsr`, and `/live` command |
| [`src/controller.ts`](src/controller.ts) | `LiveCallRegistry`, `avenlo-voice` `pluginState` domain, Session voice input, playback of completed replies, and hangup precipitation hook |
| [`src/routes.ts`](src/routes.ts) | Local `/plugins/avenlo-voice/*` HTTP, SSE, and exact audio WebSocket routes requiring an authenticated owner |
| [`src/settings.ts`](src/settings.ts) | `$DSH_HOME/avenlo-voice/config.json` atomic persistence and `dsh-livevoice/aliyun` key migration |
| [`src/provider/openai-compatible.ts`](src/provider/openai-compatible.ts) | OpenAI-compatible HTTP ASR/TTS provider with RMS VAD and local/HTTPS endpoint validation |
| [`src/edge-whale-tts.ts`](src/edge-whale-tts.ts) | Free Microsoft Edge Neural TTS (`zh-CN-XiaoyiNeural`) 24 kHz mono PCM16 streaming fallback |
| [`src/local-sapi-tts.ts`](src/local-sapi-tts.ts) | Windows `System.Speech` persistent NDJSON local 24 kHz PCM16 broadcast fallback |
| [`src/broadcast-cache.ts`](src/broadcast-cache.ts) | Two-tier memory LRU + HMAC-SHA256 disk PCM cache under `$DSH_HOME/avenlo-voice/broadcast-cache` |
| [`src/hangup-precipitation.ts`](src/hangup-precipitation.ts) | Non-blocking post-hangup extraction of meaningful spoken exchanges and oral commitments |
| [`src/aliyun/preview.ts`](src/aliyun/preview.ts) | Safe preview validation and disk-cached 24 kHz WAV synthesis under `$DSH_HOME/avenlo-voice/previews/` |
| [`src/prompts.ts`](src/prompts.ts) | Voice system template (`LIVE_INSTRUCTIONS_TEMPLATE`), `VOICE_SESSION_SUMMARY_GUIDANCE`, and `"Agent Final Message"` wrapper |
| [`src/client/index.tsx`](src/client/index.tsx) | Client plugin (`avenlo-voice-client`), `ctx.avenloVoice`, `/hear` (`LiveHear`) and `/say` (`LiveSay`) command views, `LiveMicrophoneTester`, `LiveVoiceCloneDrawer`, and `Ctrl+Shift+L` / `Esc` / `Space` guards |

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

The plugin adds zero tools and zero static `systemPrompt` sections to text-only DSH Agents; only during active calls does it add the bounded `avenlo-voice` JSON state (at most 4096 bytes, carrying `spokenGuidance` for `session-owned` calls) plus ordinary `voice-final` user messages.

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

- **Upstream attribution and package licensing** — `package.json` declares `"license": "MIT"` with public publish config; upstream attribution and redistribution notes for code adapted from `aa2246740/dsh-livevoice` are documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **Single active call per Host and supported transports** — `LiveCallRegistry` allows one active call per Host (starting a new call closes existing calls) and requires an active bound DSH Session Agent. Live calls support Aliyun DashScope WebSocket (`omni` or `asr-tts`) and OpenAI-compatible HTTP ASR/TTS (`openai-compatible.ts`), while reminder/pet broadcasts additionally fall back to free Microsoft Edge Neural TTS (`edge-whale-tts.ts`) and Windows local SAPI (`local-sapi-tts.ts`); Codex OAuth and WebRTC signaling have been removed.
- Live calls, voice enrollment and audition require a DashScope API key. Qwen 3.8 Omni uses the workspace host. ASR and TTS synthesis use the shared endpoint for the selected region, with the workspace selector on custom narration requests when configured. Audition synthesis has a 25-second deadline, and custom TTS status queries have a six-second network timeout. Each audition cache directory keeps up to 64 WAV files and 32 MiB.
- **Audio devices, entitlements, and live DashScope acceptance stay separate** — Web Audio capture/playback, macOS microphone entitlements, Windows packaging, and real Aliyun WebSocket round-trips require live credentials and desktop/browser verification outside unit tests.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
