---
description: Avenlo QQ companion channel with 3-tier MemoryLens isolation, pure-WASM SILK voice PTT, borderless sticker vault, DeepSeek-V4.1-Flash vision fallback, and SSRF-hardened idle video surfing
---

# @deepseek-ai/dsh-avenlo-qq

English | [中文](README.zh.md)

## Summary

Host-owned OneBot v11 WebSocket channel bridging Avenlo Desktop Pet embodiment and mobile QQ sessions over the shared `$DSH_HOME/avenlo/avenlo-core.sqlite` WAL database (`AvenloCoreDbPort`), enforcing 3-tier memory isolation (`owner_main` / `social_dm` / `social_group`), 4-engine cloud TTS + `24 kHz` `silk-wasm` PTT voice bars, borderless stickers, `DeepSeek-V4.1-Flash` vision fallback, and `L2/L3` idle Bilibili/Douyin surfing.

## Architecture

- **`src/memory-lens.ts`**: Partitions turns into `owner_main`, `social_dm:qq:<uid>`, and `social_group:qq:<gid>`, strips `FORBIDDEN_SOCIAL_TOOLS` on non-owner turns, enforces SQLite `INSERT`/`UPDATE` triggers blocking untrusted `PersonaTree` mutations, and arbitrates cross-surface delivery leases (`qq_delivery_leases`).
- **`src/voice-dsp.ts`, `src/voice-providers.ts` & `src/voice-queue.ts`**: Acyclic PCM/WAV resampler (`fmt `-aware multi-channel & sample-rate normalization) and bounded serial cloud TTS queue (`MAX_QUEUE = 3`, `STALE_WAIT_MS = 28_000`, voice-signature-scoped true LRU `pcmCache`) supporting zero-key `晓伊` (`edge-whale`), Breeze (`breeze-tts-2`), Alibaba Bailian `cosyvoice-v3.5-flash` / `qwen3-tts-*`, and Doubao Seed-TTS 2.0 (`seed-icl-2.0` / `seed-tts-2.0`), plus `< 2.5s` short-PTT `silk-wasm.decode` + `avenloVoiceAsr.transcribe(Buffer, AbortSignal)` fallback.
- **`src/vision-router.ts`**: 10-minute capability cache falling back from text-only chat models to `deepseek-official` / `deepseek-flash` (`DeepSeek-V4.1-Flash`), passing required `system` and `AbortSignal` stream fields, with `UNSUPPORTED_REASONING_EFFORT` retry and `selectAnimationGridFrames` 2x2 GIF/WebP sampling.
- **`src/stickers-store.ts`**: `16 MiB` unified sticker cap, PNG/APNG/GIF/WebP/JPEG magic-byte dimension sniffing, borderless `sub_type: 1` / 4-field `mface` rendering, `不随机` lock, and manual pin eviction immunity.
- **`src/media-guard.ts` & `src/video-surf.ts`**: Per-hop pinned-IP TLS lookup + DNS/IPv4/IPv6 SSRF guard (`::ffff:127.0.0.1`, `64:ff9b::`, `2002::`), `-protocol_whitelist file,pipe` local FFmpeg isolation, Bilibili WBI MD5 signing + 24h risk backoff, Douyin `_ROUTER_DATA` extraction, and `simulated_surf = 1` read-only ledger.
- **`src/onebot-client.ts` & `src/remote.ts`**: Deduplicated OneBot v11 WebSocket JSON-RPC client (startup `ECONNREFUSED` auto-reconnect, 64-bit-safe ID serialization, `add_custom_face`, `< 10 ms` panic latch) and `QqCompanionUiService extends TypertRemoteService` (9 bare `@Remote` methods guarded by `principal.kind === 'owner'`).

## Model Experience

### Scoped QQ Turn Envelope and Multimodal Fallbacks

#### What the model sees

- Verified single-owner private QQ messages enter the `owner_main` lens as plain sanitized user turns sharing commute continuity with the desktop pet.
- Multi-message or social turns arrive wrapped in an XML-escaped `<qq_turn_batch scope="..." trust="untrusted_social">` envelope with `[msg#N nick(uid)]` speaker attribution while host/companion mutation tools are physically removed.
- Outbound `[sticker:tag]` and `[tone:emotion]` markers are stripped before TTS synthesis and rendered as native borderless QQ stickers and emotion-steered `24 kHz` SILK voice bars.

#### Token effect

- Event-driven `GroupBatchCoalescer` (`3.5s` quiet pause, `8.0s` ceiling, `@bot` fast path) and zero-LLM `evaluateAmbientGroupChimeIn` (`12 min` cooldown, `8/day` cap) prevent ambient group noise from burning model tokens.
- Idle video surfing is gated to `L2_IDLE_TRANSITION` / `L3_DEEP_IDLE` under a hard `12,000` daily token cap.

#### KV Cache effect

- Neither `systemPrompt` sections nor active tool schemas mutate mid-turn; tool filtering is fixed per preset (`avenlo-qq-owner` vs `avenlo-qq-social`), preserving prefix KV cache reuse across turns.

## Known Limitations and Deferred Work

- Outbound QQ native voice bar (`record` segment) encoding requires the optional pure-WASM `silk-wasm` runtime package; when `silk-wasm` is not installed, browser WAV voice audition in the Companion tab continues to work while outbound SILK encoding reports a clear missing-codec diagnostic.
- Idle Bilibili and Douyin video surfing is permanently locked to read-only local digests (`PUBLIC_COMMENT_DISABLED = true` and SQLite `CHECK (simulated_surf = 1)`); public comment posting is intentionally unsupported.
- Douyin anti-crawl fallback relies on an optional host-provided offscreen Electron `BrowserWindow` driver (`DouyinOffscreenDriver` in isolated `persist:douyin` partition) when plain HTTPS share HTML omits `_ROUTER_DATA`.
