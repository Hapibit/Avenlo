---
description: Avenlo QQ 分身通道：三层 MemoryLens 记忆隔离、纯 WASM SILK 原生语音条、无白边表情包金库、DeepSeek-V4.1-Flash 视觉回退与抗 SSRF 闲时冲浪
---

# @deepseek-ai/dsh-avenlo-qq

[English](README.md) | 中文

## 简介

运行于 Host 侧的 OneBot v11 WebSocket 双端分身通道，基于共享 `$DSH_HOME/avenlo/avenlo-core.sqlite` WAL 数据库（`AvenloCoreDbPort`）衔接桌面桌宠与手机 QQ 会话，提供三层记忆隔离（`owner_main` / `social_dm` / `social_group`）、四引擎云端 TTS + `24 kHz` `silk-wasm` 原生语音条、无白边表情包、`DeepSeek-V4.1-Flash` 视觉回退及 `L2/L3` 闲时 B 站/抖音只读冲浪。

## 架构说明

- **`src/memory-lens.ts`**：将每轮对话划分为 `owner_main`、`social_dm:qq:<uid>` 与 `social_group:qq:<gid>`，对非主人轮次物理剥离 `FORBIDDEN_SOCIAL_TOOLS`，通过 SQLite `INSERT`/`UPDATE` 触发器阻断非授信记忆写入 `PersonaTree`，并以 `qq_delivery_leases` 仲裁双端主动触达去重。
- **`src/voice-dsp.ts`、`src/voice-providers.ts` 与 `src/voice-queue.ts`**：无环 PCM/WAV 重采样器（解析 `fmt ` 块完成多声道下混与非 24kHz 采样率归一）及云端串行防堵语音队列（`MAX_QUEUE = 3`、`STALE_WAIT_MS = 28_000`、绑定音色签名的真 LRU 缓存），支持免密钥 `晓伊`（`edge-whale`）、Breeze（`breeze-tts-2`）、阿里百炼 `cosyvoice-v3.5-flash` / `qwen3-tts-*` 与豆包 Seed-TTS 2.0（`seed-icl-2.0` / `seed-tts-2.0`），并提供 `< 2.5s` 短语音 `silk-wasm.decode` + `avenloVoiceAsr.transcribe(Buffer, AbortSignal)` 本地兜底转写。
- **`src/vision-router.ts`**：10 分钟模型能力缓存，当主对话模型仅支持文本时自动无缝回退至同密钥 `deepseek-official` / `deepseek-flash`（`DeepSeek-V4.1-Flash`），补齐 `system` 与 `AbortSignal` 流式契约，内置 `UNSUPPORTED_REASONING_EFFORT` 自动剥离重试与 `selectAnimationGridFrames` 动图 2x2 抽帧。
- **`src/stickers-store.ts`**：统一 `16 MiB` 体积上限，支持 PNG/APNG/GIF/WebP/JPEG 魔数与尺寸嗅探、无白边 `sub_type: 1` 与 4 字段原生 `mface` 出站、`不随机` 锁定及手动收藏免淘汰保护。
- **`src/media-guard.ts` 与 `src/video-surf.ts`**：逐跳固定 IP（Pinned-IP TLS Lookup）+ DNS/IPv4/IPv6 SSRF 防护（拦截 `::ffff:127.0.0.1`、`64:ff9b::`、`2002::` 等内网映射）、`-protocol_whitelist file,pipe` 本地 FFmpeg 隔离、B 站 WBI 签名与 24 小时风控退避、抖音 `_ROUTER_DATA` 解析及 `simulated_surf = 1` 只看不评冲浪账本。
- **`src/onebot-client.ts` 与 `src/remote.ts`**：并发重连去重的 OneBot v11 WebSocket 客户端（启动 `ECONNREFUSED` 自动重连、64 位安全 ID 序列化、`add_custom_face` 与 `< 10 ms` 闭麦锁）及 `QqCompanionUiService extends TypertRemoteService`（9 个裸 `@Remote` 方法均强制校验 `principal.kind === 'owner'`）。

## 模型体验

### 分域 QQ 轮次信封与多模态自动回退

#### 模型可见内容

- 已验证主人的单条私聊直接进入 `owner_main` 透镜，与桌面桌宠共享通勤记忆连续性。
- 多人聚合或外部社交轮次统一包裹在转义后的 `<qq_turn_batch scope="..." trust="untrusted_social">` 信封中并标注 `[msg#N 昵称(uid)]`，同时物理移除全部宿主机与搭子写工具。
- 回复中的 `[sticker:标签]` 与 `[tone:情绪]` 标记会在进入 TTS 前自动剥离，分别渲染为无白边原生表情包与带情绪指令的 `24 kHz` SILK 语音条。

#### Token 影响

- 事件驱动 `GroupBatchCoalescer`（`3.5s` 静默停顿、`8.0s` 上限、`@bot` 快车道）与零 LLM 开销的 `evaluateAmbientGroupChimeIn`（`12 分钟` 冷却、每日 `8 次` 上限）避免群聊背景噪音消耗模型 Token。
- 闲时电子养鱼严格限制在 `L2_IDLE_TRANSITION` / `L3_DEEP_IDLE` 空闲态，并受每日 `12,000` Token 硬上限约束。

#### KV 缓存影响

- 轮次内不动态改写 `systemPrompt` 段落或工具列表；工具集按预设（`avenlo-qq-owner` 与 `avenlo-qq-social`）静态固定，保持跨轮次前缀 KV 缓存命中率。

## 已知限制与后续工作

- QQ 原生语音条（`record` 段）SILK v3 编码依赖可选纯 WASM 包 `silk-wasm`；未安装该包时，搭子面板内的 WAV 音色试听仍可正常工作，出站 SILK 编码会明确返回缺少编解码器诊断。
- 闲时 B 站与抖音冲浪永久硬锁为本地只读摘要（`PUBLIC_COMMENT_DISABLED = true` 且 SQLite 强制 `CHECK (simulated_surf = 1)`），不支持自动发送公开评论或弹幕。
- 当抖音分享页纯 HTTPS HTML 未内联 `_ROUTER_DATA` 时，反爬兜底依赖宿主按需注入隔离 `persist:douyin` 分区的离屏 Electron `BrowserWindow` 驱动（`DouyinOffscreenDriver`）。
