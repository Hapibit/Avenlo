---
description: "Avenlo QQ companion channel bundle with 3-tier MemoryLens isolation, pure-WASM SILK voice PTT, borderless sticker vault, DeepSeek-V4.1-Flash vision fallback, and SSRF-hardened idle video surfing."
kind: "package-bundle"
---

# @deepseek-ai/dsh-avenlo-qq

English | [中文](README.zh.md)

## Summary

Add the Host-owned OneBot v11 WebSocket QQ companion channel to a profile over the shared `$DSH_HOME/avenlo/avenlo-core.sqlite` WAL database (`AvenloCoreDbPort`). Profiles gain 3-tier memory isolation (`owner_main`, `social_dm`, `social_group`), 4-engine cloud TTS with `24 kHz` `silk-wasm` PTT voice bars, borderless stickers, `DeepSeek-V4.1-Flash` vision fallback, and read-only `L2/L3` idle Bilibili/Douyin surfing. `@deepseek-ai/dsh-web-app` includes this layer by default.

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

### Install into a profile

[`@deepseek-ai/dsh-web-app`](../../bundle/web-app/README.md) already includes the `avenlo-qq` row, so Web and Desktop profiles mount it automatically. For a custom profile, install or remove this bundle layer via `dsh plugin`:

```text
dsh plugin --profile <name> add @deepseek-ai/dsh-avenlo-qq
dsh plugin --profile <name> remove @deepseek-ai/dsh-avenlo-qq
```

Reconciliation activates [`cordis.patch.yml`](cordis.patch.yml), which inserts the `avenlo-qq` plugin row injecting `avenloCoreDb`. The default patch values are listed below, and all ten fields of `AvenloQqPluginConfig` are documented in the [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-avenlo-qq):

| Field | Default | Meaning |
|---|---|---|
| `onebotWsUrl` | `'ws://127.0.0.1:3001'` | OneBot v11 WebSocket endpoint URL (`ws://` or `wss://`) |
| `ownerQqId` | `''` | Verified owner QQ user identifier bound to `owner_main` |
| `ttsBackend` | `'edge-whale'` | Active cloud TTS synthesis backend (zero-key default) |
| `defaultVoice` | `'zh-CN-XiaoyiNeural'` | Default speaker or cloned voice identifier for outbound voice bars |
| `speechRate` | `1.15` | Speech rate multiplier clamped to `[0.75, 1.50]` |
| `surfEnabled` | `false` | Whether `L2/L3` idle Bilibili and Douyin read-only surfing is enabled |

### What you get

This layer bridges Avenlo Desktop Pet embodiment and mobile QQ sessions with `owner_main` / `social_dm` / `social_group` isolation, 4-engine cloud TTS and optional `24 kHz` `silk-wasm` PTT voice bars, borderless stickers, `DeepSeek-V4.1-Flash` vision fallback, read-only `L2/L3` idle Bilibili/Douyin surfing, and the owner-only `QqCompanionUiService` Remote.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- **`src/memory-lens.ts`**: Partitions turns into `owner_main`, `social_dm:qq:<uid>`, and `social_group:qq:<gid>`, strips `FORBIDDEN_SOCIAL_TOOLS` on non-owner turns, enforces SQLite `INSERT`/`UPDATE` triggers blocking untrusted `PersonaTree` mutations, and arbitrates cross-surface delivery leases (`qq_delivery_leases`).
- **`src/voice-dsp.ts`, `src/voice-providers.ts` & `src/voice-queue.ts`**: Acyclic PCM/WAV resampler (`fmt `-aware multi-channel & sample-rate normalization) and bounded serial cloud TTS queue (`MAX_QUEUE = 3`, `STALE_WAIT_MS = 28_000`, voice-signature-scoped true LRU `pcmCache`) supporting zero-key `晓伊` (`edge-whale`), Breeze (`breeze-tts-2`), Alibaba Bailian `cosyvoice-v3.5-flash` / `qwen3-tts-*`, and Doubao Seed-TTS 2.0 (`seed-icl-2.0` / `seed-tts-2.0`), plus `< 2.5s` short-PTT `silk-wasm.decode` + `avenloVoiceAsr.transcribe(Buffer, AbortSignal)` fallback.
- **`src/vision-router.ts`**: 10-minute capability cache falling back from text-only chat models to `deepseek-official` / `deepseek-flash` (`DeepSeek-V4.1-Flash`), passing required `system` and `AbortSignal` stream fields, with `UNSUPPORTED_REASONING_EFFORT` retry.
- **`src/stickers-store.ts`**: `16 MiB` unified sticker cap, PNG/APNG/GIF/WebP/JPEG magic-byte dimension sniffing, borderless `sub_type: 1` / 4-field `mface` rendering, `不随机` lock, and manual pin eviction immunity.
- **`src/media-guard.ts` & `src/video-surf.ts`**: Per-hop pinned-IP TLS lookup + DNS/IPv4/IPv6 SSRF guard (`::ffff:127.0.0.1`, `64:ff9b::`, `2002::`), `-protocol_whitelist file,pipe` local FFmpeg isolation, Bilibili WBI MD5 signing + 24h risk backoff, Douyin `_ROUTER_DATA` extraction, and `simulated_surf = 1` read-only ledger.
- **`src/onebot-client.ts` & `src/remote.ts`**: Deduplicated OneBot v11 WebSocket JSON-RPC client (startup `ECONNREFUSED` auto-reconnect, 64-bit-safe ID serialization, `add_custom_face`, `< 10 ms` panic latch) and `QqCompanionUiService extends TypertRemoteService` (9 bare `@Remote` methods guarded by `principal.kind === 'owner'`).

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Adjacent pages for sibling Avenlo services, profile composition, configuration, and attribution.

- [Avenlo package group](../README.md) — overview of sibling Avenlo server packages.
- [Web app bundle](../../bundle/web-app/README.md) — default profile composition that mounts `avenlo-qq`.
- [Configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-avenlo-qq) — generated `AvenloQqPluginConfig` fields and defaults.
- [Third-party notices](THIRD_PARTY_NOTICES.md) — attribution for adapted components.

-----

<a id="model-experience"></a>
## Model Experience

### Scoped QQ Turn Envelope and Multimodal Fallbacks

#### What the model sees

Verified single-owner private QQ messages enter the `owner_main` lens as plain sanitized user turns sharing commute continuity with the desktop pet. Multi-message or social turns arrive wrapped in an XML-escaped `<qq_turn_batch scope="..." trust="untrusted_social">` envelope with `[msg#N nick(uid)]` speaker attribution while host/companion mutation tools are physically removed. Outbound `[sticker:tag]` and `[tone:emotion]` markers are stripped before TTS synthesis and rendered as native borderless QQ stickers and emotion-steered `24 kHz` SILK voice bars.

#### Token effect

Event-driven `GroupBatchCoalescer` (`3.5s` quiet pause, `8.0s` ceiling, `@bot` fast path) and zero-LLM `evaluateAmbientGroupChimeIn` (`12 min` cooldown, `8/day` cap) prevent ambient group noise from burning model tokens. Idle video surfing is gated to `L2_IDLE_TRANSITION` / `L3_DEEP_IDLE` under a hard `12,000` daily token cap.

#### KV Cache effect

Neither `systemPrompt` sections nor active tool schemas mutate mid-turn; tool filtering is fixed per preset (`avenlo-qq-owner` vs `avenlo-qq-social`), preserving prefix KV cache reuse across turns.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Outbound QQ native voice bar (`record` segment) encoding requires the optional pure-WASM `silk-wasm` runtime package; when `silk-wasm` is not installed, browser WAV voice audition in the Companion tab continues to work while outbound SILK encoding reports a clear missing-codec diagnostic.
- Idle Bilibili and Douyin video surfing is permanently locked to read-only local digests (`PUBLIC_COMMENT_DISABLED = true` and SQLite `CHECK (simulated_surf = 1)`); public comment posting is intentionally unsupported.
- Douyin anti-crawl fallback relies on an optional host-provided offscreen Electron `BrowserWindow` driver (`DouyinOffscreenDriver` in isolated `persist:douyin` partition) when plain HTTPS share HTML omits `_ROUTER_DATA`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
