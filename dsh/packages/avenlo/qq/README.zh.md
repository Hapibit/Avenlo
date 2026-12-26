---
description: "Avenlo QQ 分身通道组合包：三层 MemoryLens 记忆隔离、纯 WASM SILK 原生语音条、无白边表情包金库、DeepSeek-V4.1-Flash 视觉回退与抗 SSRF 闲时冲浪。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-avenlo-qq

[English](README.md) | 中文

## 概述

通过共享 `$DSH_HOME/avenlo/avenlo-core.sqlite` WAL 数据库（`AvenloCoreDbPort`）为 profile 接入运行于 Host 侧的 OneBot v11 WebSocket QQ 分身通道。profile 可获得三层记忆隔离（`owner_main`、`social_dm`、`social_group`）、四引擎云端 TTS 与 `24 kHz` `silk-wasm` 原生语音条、无白边表情包、`DeepSeek-V4.1-Flash` 视觉回退以及只读 `L2/L3` 闲时 B 站/抖音冲浪。`@deepseek-ai/dsh-web-app` 默认挂载本层。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 安装到 profile

[`@deepseek-ai/dsh-web-app`](../../bundle/web-app/README.zh.md) 已包含 `avenlo-qq` 配置行，Web 与桌面 profile 会自动挂载。自定义 profile 可通过 `dsh plugin` 安装或移除本组合包层：

```text
dsh plugin --profile <name> add @deepseek-ai/dsh-avenlo-qq
dsh plugin --profile <name> remove @deepseek-ai/dsh-avenlo-qq
```

配置调和会激活 [`cordis.patch.yml`](cordis.patch.yml) 并插入注入 `avenloCoreDb` 的 `avenlo-qq` 插件行。默认补丁值如下表所示，`AvenloQqPluginConfig` 的全部十个字段完整定义见[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-avenlo-qq)：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `onebotWsUrl` | `'ws://127.0.0.1:3001'` | OneBot v11 WebSocket 端点地址（`ws://` 或 `wss://`） |
| `ownerQqId` | `''` | 绑定到 `owner_main` 信任分区的已验证主人 QQ 号 |
| `ttsBackend` | `'edge-whale'` | 当前启用的云端 TTS 合成后端（免密钥默认值） |
| `defaultVoice` | `'zh-CN-XiaoyiNeural'` | 出站语音条的默认音色或复刻音色标识 |
| `speechRate` | `1.15` | 语速倍率，限制在 `[0.75, 1.50]` 范围内 |
| `surfEnabled` | `false` | 是否启用 `L2/L3` 闲时 B 站与抖音只读冲浪 |

### 你得到什么

本层将 Avenlo 桌面桌宠与手机 QQ 会话桥接起来，提供 `owner_main` / `social_dm` / `social_group` 三层隔离、四引擎云端 TTS 与可选 `24 kHz` `silk-wasm` 原生语音条、无白边表情包、`DeepSeek-V4.1-Flash` 视觉回退、只读 `L2/L3` 闲时 B 站/抖音冲浪以及仅限主人的 `QqCompanionUiService` Remote。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- **`src/memory-lens.ts`**：将每轮对话划分为 `owner_main`、`social_dm:qq:<uid>` 与 `social_group:qq:<gid>`，对非主人轮次物理剥离 `FORBIDDEN_SOCIAL_TOOLS`，通过 SQLite `INSERT`/`UPDATE` 触发器阻断非授信记忆写入 `PersonaTree`，并以 `qq_delivery_leases` 仲裁双端主动触达去重。
- **`src/voice-dsp.ts`、`src/voice-providers.ts` 与 `src/voice-queue.ts`**：无环 PCM/WAV 重采样器（解析 `fmt ` 块完成多声道下混与非 24kHz 采样率归一）及云端串行防堵语音队列（`MAX_QUEUE = 3`、`STALE_WAIT_MS = 28_000`、绑定音色签名的真 LRU 缓存），支持免密钥 `晓伊`（`edge-whale`）、Breeze（`breeze-tts-2`）、阿里百炼 `cosyvoice-v3.5-flash` / `qwen3-tts-*` 与豆包 Seed-TTS 2.0（`seed-icl-2.0` / `seed-tts-2.0`），并提供 `< 2.5s` 短语音 `silk-wasm.decode` + `avenloVoiceAsr.transcribe(Buffer, AbortSignal)` 本地兜底转写。
- **`src/vision-router.ts`**：10 分钟模型能力缓存，当主对话模型仅支持文本时自动无缝回退至同密钥 `deepseek-official` / `deepseek-flash`（`DeepSeek-V4.1-Flash`），补齐 `system` 与 `AbortSignal` 流式契约，内置 `UNSUPPORTED_REASONING_EFFORT` 自动剥离重试。
- **`src/stickers-store.ts`**：统一 `16 MiB` 体积上限，支持 PNG/APNG/GIF/WebP/JPEG 魔数与尺寸嗅探、无白边 `sub_type: 1` 与 4 字段原生 `mface` 出站、`不随机` 锁定及手动收藏免淘汰保护。
- **`src/media-guard.ts` 与 `src/video-surf.ts`**：逐跳固定 IP（Pinned-IP TLS Lookup）+ DNS/IPv4/IPv6 SSRF 防护（拦截 `::ffff:127.0.0.1`、`64:ff9b::`、`2002::` 等内网映射）、`-protocol_whitelist file,pipe` 本地 FFmpeg 隔离、B 站 WBI 签名与 24 小时风控退避、抖音 `_ROUTER_DATA` 解析及 `simulated_surf = 1` 只看不评冲浪账本。
- **`src/onebot-client.ts` 与 `src/remote.ts`**：并发重连去重的 OneBot v11 WebSocket 客户端（启动 `ECONNREFUSED` 自动重连、64 位安全 ID 序列化、`add_custom_face` 与 `< 10 ms` 闭麦锁）及 `QqCompanionUiService extends TypertRemoteService`（9 个裸 `@Remote` 方法均强制校验 `principal.kind === 'owner'`）。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

相邻文档涵盖同级 Avenlo 服务、profile 组合、配置定义与第三方归属说明。

- [Avenlo 包组总览](../README.zh.md)——同级 Avenlo 服务端包概览。
- [Web 应用组合包](../../bundle/web-app/README.zh.md)——默认挂载 `avenlo-qq` 的 profile 组合。
- [配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-avenlo-qq)——自动生成的 `AvenloQqPluginConfig` 字段与默认值。
- [第三方声明](THIRD_PARTY_NOTICES.md)——适配组件的归属说明。

-----

<a id="model-experience"></a>
## 模型体验

### 分域 QQ 轮次信封与多模态自动回退

#### 模型可见内容

已验证主人的单条私聊直接进入 `owner_main` 透镜，与桌面桌宠共享通勤记忆连续性。多人聚合或外部社交轮次统一包裹在转义后的 `<qq_turn_batch scope="..." trust="untrusted_social">` 信封中并标注 `[msg#N 昵称(uid)]`，同时物理移除全部宿主机与搭子写工具。回复中的 `[sticker:标签]` 与 `[tone:情绪]` 标记会在进入 TTS 前自动剥离，分别渲染为无白边原生表情包与带情绪指令的 `24 kHz` SILK 语音条。

#### Token 影响

事件驱动 `GroupBatchCoalescer`（`3.5s` 静默停顿、`8.0s` 上限、`@bot` 快车道）与零 LLM 开销的 `evaluateAmbientGroupChimeIn`（`12 分钟` 冷却、每日 `8 次` 上限）避免群聊背景噪音消耗模型 Token。闲时电子养鱼严格限制在 `L2_IDLE_TRANSITION` / `L3_DEEP_IDLE` 空闲态，并受每日 `12,000` Token 硬上限约束。

#### KV 缓存影响

轮次内不动态改写 `systemPrompt` 段落或工具列表；工具集按预设（`avenlo-qq-owner` 与 `avenlo-qq-social`）静态固定，保持跨轮次前缀 KV 缓存命中率。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- QQ 原生语音条（`record` 段）SILK v3 编码依赖可选纯 WASM 包 `silk-wasm`；未安装该包时，搭子面板内的 WAV 音色试听仍可正常工作，出站 SILK 编码会明确返回缺少编解码器诊断。
- 闲时 B 站与抖音冲浪永久硬锁为本地只读摘要（`PUBLIC_COMMENT_DISABLED = true` 且 SQLite 强制 `CHECK (simulated_surf = 1)`），不支持自动发送公开评论或弹幕。
- 当抖音分享页纯 HTTPS HTML 未内联 `_ROUTER_DATA` 时，反爬兜底依赖宿主按需注入隔离 `persist:douyin` 分区的离屏 Electron `BrowserWindow` 驱动（`DouyinOffscreenDriver`）。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
