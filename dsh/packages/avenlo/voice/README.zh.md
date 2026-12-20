---
description: "Avenlo 实时语音组合包：将绑定 DSH 会话接入阿里云百炼或 OpenAI 兼容语音、免费 Edge/SAPI 播报兜底以及试听/播报缓存。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-avenlo-voice

[English](README.md) | 中文

## 概述

通话控件只出现在发起入口。聊天输入框左侧的蓝色声波按钮在接通后原位换为动态小球，再点一次挂断。右侧麦克风用于听写。桌宠通话归属发起的桌宠。Skydive 通话由顶部浮条管理，控屏消息进入独立的 DSH 会话。

`@deepseek-ai/dsh-avenlo-voice` 通过 `Ctrl+Shift+L`、`Cmd+Shift+L`、`/live` 或输入框按钮，将绑定的 DSH 会话接入阿里云百炼 WebSocket 实时语音（`qwen3.8-omni-flash-realtime` 或 `asr-tts`）或 OpenAI 兼容 HTTP 语音端点。针对提醒与桌宠播报（`avenloReminderSpeech`），内置零密钥免费微软 Edge 神经语音与 Windows 本地 SAPI 兜底及二级 PCM 缓存。本包使用 `avenlo-voice` 标识（只读兼容历史 `dsh-livevoice` 日志），涵盖精选与定制音色、麦克风权限恢复、挂断后沉淀、WAV 试听缓存及搭子静默抑制，由 `@deepseek-ai/dsh-web-app` 挂载。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

通过 Composer 中的 **Live** 按钮、`Ctrl+Shift+L`（macOS 为 `Cmd+Shift+L`）或 `/live` 开启实时通话。焦点不在输入框与弹窗内时按 `Esc` 结束通话；焦点位于实时语音条时按 `Space` 静音或取消静音。

通话绑定所选主会话。通过宿主鉴权的所有者可从未归档的主会话发起通话，宿主在需要时通过会话控制器恢复其 Agent。若当前会话不可用，打开一个可用的主会话后重试。

### 安装到 profile

[`@deepseek-ai/dsh-base`](../../bundle/base/README.zh.md) 已包含 `avenlo-voice` 配置行，基于 base 的 profile 会自动挂载。自定义 profile 可通过 `dsh plugin` 安装或移除本组合包层：

```text
dsh plugin --profile <name> add @deepseek-ai/dsh-avenlo-voice
dsh plugin --profile <name> remove @deepseek-ai/dsh-avenlo-voice
```

配置调和会激活 [`cordis.patch.yml`](cordis.patch.yml) 并插入 `avenlo-voice` 插件行。部署配置支持四个字段（`Config`），完整定义见[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-avenlo-voice)：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 启动时启用或禁用宿主实时语音插件 |
| `voice` | `'Tina'` | 未另行配置时的默认阿里云 Omni 实时语音音色标识 |
| `turnSettleMs` | `300` | 最终 ASR 分段后提交合并转写前的静默等待窗口（毫秒，`0..1000`） |
| `turnContinuationMs` | `3000` | 检测到本地续说后等待远端续说信号或下一段定稿的上限（毫秒，`1000..15000`） |

### 你得到什么

在「语音通话」中，调整服务信息后点击「保存连接」。音色和播报语速更改后立即生效。独立流式识别沿用播报音色，切换到实时直连后可选择或复刻实时音色。使用 OpenAI 兼容服务时，展开「模型与连接诊断」可修改模型、测试连接并试听。

宿主优先读取语音独立凭据 `avenlo-voice/aliyun`。使用百炼官方端点时，也可复用模型设置保存的 `DASHSCOPE_API_KEY` 命名凭据。进程环境变量可作后备。其他设置保存在 `$DSH_HOME/avenlo-voice/config.json`。已有的 `dsh-livevoice/aliyun` 凭据和浏览器 `dsh-livevoice.voice` 偏好迁移到新名称，旧会话交接记录仍可读取。

「仅语音」和「语音＋已授权画面」都会在创建音频上下文、申请麦克风和拨号前请求 `GET /plugins/avenlo-voice/status?skydive=1`。即使普通通话使用 ASR/TTS，Host 也会在本地检查 Omni 配置，响应中不包含凭据提示、服务地址或业务空间 ID。缺少配置时，`session.snapshot.errorCode` 返回 `API_KEY_REQUIRED` 或 `WORKSPACE_ID_REQUIRED`。

控屏会话使用 `semantic_vad_ec` 和 340 毫秒静音阈值。普通通话仍保留 1200 毫秒的停顿余量。静音阈值不代表从说话到点击的总耗时。

控屏语音连接断开、当前识别失效或通话结束时，控制器会中断正在执行的桌面计划。重连后不续发旧队列，下一句语音定稿可以发起新计划。

`avenloVoicePresence.currentSkydiveInstruction` 将一句语音定稿绑定到当前通话、会话和消息。百炼实时适配器会核对 `item_id` 与当前语音段是否一致。用户重新开口、静音、断线或挂断时，旧指令随即失效。`verifiedAsrTextForMessage` 保留历史转写来源核验能力，不能授权控屏。

主智能体接收控屏请求后，语音追踪会记录首次模型输出 `first_model_delta`（包括推理或工具片段）、首次操作请求 `first_action_request`（可能尚未获批）和首次后端输入确认 `first_input_ack`（经快速输入数据面派发时附带 `requestId`、`dispatchToNativeMs` 与 `dispatchToAckMs`）。`sinceAsrMs` 从转写定稿算起，`sinceActionRequestMs` 从对应工具请求算起，快速输入耗时严格自 `fast_dispatch_received_at` 单独计量，不与 ASR 或模型思考混淆。这些时间不含麦克风停声检测，输入确认不能证明应用已响应。在 `session.started` 时 Skydive 即预热控制面能力与 CoDrive 租约，在 `close()` 时立即释放租约。本地快捷键不经过模型追踪。

关闭画面共享时，控屏浮条仍可显示本次通话的实时字幕。百炼的 `text` 与 `stash` 合并后替换用户当前草稿，草稿不会写入对话或触发操作。助手语音字幕按原始片段追加，最终稿到达后替换预览。完整指令从同段停声到识别定稿的耗时计入等待窗口。没有取到画面时，120 毫秒后可随下一包音频重新取帧。两次实际发送图片仍至少间隔一秒。

控屏只接受有明确语音段标识的最终转写。用户插话、识别失败或断线时，丢弃尚未提交的指令。暂停与停止优先处理。只有驱动明确表示尚未派发且需要首次授权或动作审核时，本地快捷键才转入常规操作审核。窗口被拦截或结果未知时不自动重试。

控屏语音仅为本次通话选择已配置的百炼 Omni 实时模型。缺少凭据、缺少必需的业务空间或提供方不兼容时停止拨号，不降级为独立 ASR/TTS。实时模型直接接收 PCM16 音频。`voice_delegate_task` 仅作提案，响应提交后回传 `proposal_only`，不触发桌面操作。Host 从最终转写生成任务和纠正指令，携带 `source.skydive: true` 标记并仅在图形界面内执行；在开启桌面控制且主模型支持看图时，可直接随该条 Skydive 交接消息附带一张最新授权的主屏截图，省去首轮空转观察。仅在用户明确开启画面共享且目标窗口仍有授权时，才可向实时语音模型发送近期画面；环境伴看缓冲帧不会附加到 Skydive 交接中，语音共享通路也拒绝整屏。

Omni 先通过 WebSocket 发送音频，再发送画面。每秒最多发送一张以 Base64 编码的 JPEG，原图压缩后不超过 190 KiB。仅发送开启共享之后采集且距今不足两秒的画面。编码完成后再次核对授权、目标和采集时间。用户停止说话、通话关闭或连接拥堵时，丢弃待发送的画面。

切换通话方式仅保存该选项。修改百炼业务空间 ID 后，点击「保存连接」。如果服务端确认的 ID 与输入不符，界面保留草稿并提示重新保存。如果清空后仍从服务地址或环境继承 ID，界面会显示实际生效的值。

通话支持阿里云百炼「独立流式识别」（`asr-tts`，默认，`qwen-audio-3.1-asr-flash-streaming`）、阿里云「Omni 实时识别」（`omni`，Qwen-Omni 实时连接）以及「OpenAI 兼容」本机或远端 HTTP ASR+TTS（`src/provider/openai-compatible.ts`，基于 16 kHz PCM16 RMS VAD、`/audio/transcriptions` 与 `/audio/speech`，本机环回免密钥、远端 HTTPS 校验 API Key）。由会话处理的 ASR/TTS 通话以 `{ kind: 'user', form: 'voice-final' }` 将最终转写交给绑定的 DSH 会话，并除 `/live` 斜杠命令外，通过 `conversation.chat.commandview` 上的 `avenlo-voice-hear`（`/hear`，`LiveHear`）与 `avenlo-voice`（`/say`，`LiveSay`）命令视图呈现听写与播报记录。会话决定答案及所需工具。完成本轮后，当前配置的 TTS 播报一次明确标记的 `<spoken>` 口述答案，普通纯文本短答可直接播报。长答缺少标记时，宿主把定稿原句编号，同一会话模型可通过一次无工具请求选择。选择无法核对时，通话显示本轮仅有文字回复。完整答案和出处留在文字对话中。

挂断通话时，`precipitateVoiceCallOnHangup`（`src/hangup-precipitation.ts`）从定稿口语记录中提取有界、过滤凭据后的有效对话与口头约定，以非阻塞容错方式投递至已挂载的记忆与搭子线索管线。对于 `avenloReminderSpeech` 提醒与桌宠短句播报，当云端 TTS 未配置或不可用时，宿主自动回退至免费微软 Edge 神经语音（`src/edge-whale-tts.ts`，`zh-CN-XiaoyiNeural` 流式解码为 24 kHz 单声道 PCM16）及 Windows 本地常驻 `System.Speech` SAPI 进程（`src/local-sapi-tts.ts`），并搭配内存 + HMAC-SHA256 磁盘二级 PCM 缓存（`src/broadcast-cache.ts`，内存上限 24 条 / 8 MiB，磁盘 `$DSH_HOME/avenlo-voice/broadcast-cache` 上限 32 文件 / 16 MiB，可通过 `POST /plugins/avenlo-voice/cache/clear` 清理）。

最终分段后静默 `turnSettleMs` 毫秒，宿主提交一次合并转写。下一段识别期间，新的转写进度或有声麦克风输入可以延长等待。如果本地先检测到续说，宿主最多等 `turnContinuationMs` 接收 Omni 的下一段起点或定稿。挂断会丢弃待提交输入。再次开口会清空播放并取消等待中的合成。此前回合的迟到结果留在文字对话中。

音色目录提供精选 Omni 音色（默认 `Tina`）和 CosyVoice v3 Flash 音色（北京默认 `longanhuan_v3`，新加坡默认 `longanhuan`），并通过自定义复刻与音色设计抽屉（`LiveVoiceCloneDrawer.tsx` 导出 `LiveOmniCloneDrawer` 与 `LiveTtsStudioDrawer`，前端校验单声道、`<= 60 s`、`<= 10 MiB` 后提交至 `POST /plugins/avenlo-voice/voices`）完成注册。宿主将 `POST /plugins/avenlo-voice/voices/preview` 生成的 24 kHz WAV 试听音频缓存于 `$DSH_HOME/avenlo-voice/previews/<kind>/`。缓存使用不透明的文件名，按生效的端点、地域、工作空间、合成模型、凭据和音色区分。旧缓存文件仍按常规规则淘汰。百炼在 WebSocket 握手时返回 HTTP 401 或 403，设置页会提示检查 API Key 和地域。

当 `avenloCompanion` 请求主动静默（`silent`、`muted` 或 `proactivity === 0`）时，主动语音播报与 `ctx.avenloReminderSpeech.synthesize` 会被抑制，同时界面字幕照常更新；用户主动拨打的通话只受显式 `silent` / `muted` 影响，`proactivity === 0` 不会让通话只显示文字而不播报。在缺少 `com.apple.security.device.audio-input` 权限的 macOS 桌面构建中，恢复界面提供系统隐私设置跳转与不连接任何模型的纯本地麦克风自检。

在设置页确认后可从本地列表移除自定义 Omni 音色。移除当前音色后清理默认选择，保存失败时保留已保存列表。可在音色设计面板试听生成的样音。

点击通话时创建音频上下文，当前通话复用该上下文。浏览器暂停音频时可点击「恢复播放」。浏览器拦截自动试听时可手动操作音频控件。设置页记住当前连接最近确认通过的自定义 TTS 音色状态，宿主在选择或使用该音色时仍会重新核验。

-----

<a id="understand-the-implementation"></a>
## 理解实现

输入区在通话和失败时使用紧凑的控制条。待确认的自定义播报音色可在卡片上直接刷新状态，百炼确认可用后即可试听和选用。

<details>
<summary>实现细节——点击展开</summary>

本节概述宿主与客户端架构及阿里云传输接线；可观察用法与限制见[使用本包](#use-this-package)。

### 设计理念

[`apply`](src/index.ts) 注册 `avenloReminderSpeech`、`avenloVoicePresence`（`hasActiveCall`、`activeCallCount` 及纯内存 24h TTL 的 `verifiedAsrTextForMessage` 真 ASR 原文核验）、`avenloVoiceAsr`（面向桌宠轻量语音回复的单句 16 kHz 单声道 PCM16 `transcribe`，复用 OpenAI 兼容或阿里云 ASR 且不启动实时通话）、`LiveCallRegistry`、`/live` 斜杠命令，以及 `/plugins/avenlo-voice/*` 宿主 WebServer 路由（`status`、`settings`、`cache/clear`、`voices`、`voices/preview`、`local-discovery`、`microphone-settings`、`calls`、`events`、`audio` WebSocket 升级、`stop` 与 `cancel`）。`LiveCallRegistry` 通过 `enqueue` 串行保障同一宿主仅维持一通活跃通话，按会话开启可释放的 `avenlo-voice` `pluginState` 域（上限 4096 字节），并在 `/plugins/avenlo-voice/audio` 上双工传输 16 kHz 上行 / 24 kHz 下行 PCM16 音频。客户端入口（`./client`）提供 `ctx.avenloVoice`（`LiveVoiceControl`，含 `sessionOf`、`activeSessionId`、`setPushToTalk`、`recordUtterance`、`panicStopLocal`、`stopFence`、`activity`、`subscribeActivity`）与 `composerVoiceControls`、快捷键守卫、设置页（`LiveVoiceCloneDrawer`）以及输入框语音芯片与 `/hear`（`LiveHear`、`avenlo-voice-hear`）/ `/say`（`LiveSay`、`avenlo-voice`）命令视图。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | 插入 `avenlo-voice` 宿主插件行的 profile 组合包层 |
| [`src/index.ts`](src/index.ts) | 插件入口（`avenlo-voice`）、4 字段 `Config` schema、`avenloReminderSpeech`、`avenloVoicePresence`、`avenloVoiceAsr` 与 `/live` 命令 |
| [`src/controller.ts`](src/controller.ts) | `LiveCallRegistry`、`avenlo-voice` `pluginState` 域、会话语音输入、已完成回复播报与挂断沉淀触发 |
| [`src/routes.ts`](src/routes.ts) | 仅限本地回环且要求通过所有者认证的 `/plugins/avenlo-voice/*` HTTP、SSE 和精确路径的音频 WebSocket 路由 |
| [`src/settings.ts`](src/settings.ts) | `$DSH_HOME/avenlo-voice/config.json` 原子落盘与 `dsh-livevoice/aliyun` 凭据迁移 |
| [`src/provider/openai-compatible.ts`](src/provider/openai-compatible.ts) | 支持 RMS VAD 与本机/HTTPS 校验的 OpenAI 兼容 HTTP ASR/TTS 提供方 |
| [`src/edge-whale-tts.ts`](src/edge-whale-tts.ts) | 免费微软 Edge 神经语音（`zh-CN-XiaoyiNeural`）24 kHz 单声道 PCM16 流式播报兜底 |
| [`src/local-sapi-tts.ts`](src/local-sapi-tts.ts) | Windows `System.Speech` 常驻 NDJSON 本地 24 kHz PCM16 播报兜底 |
| [`src/broadcast-cache.ts`](src/broadcast-cache.ts) | 内存 LRU + `$DSH_HOME/avenlo-voice/broadcast-cache` HMAC-SHA256 磁盘二级 PCM 缓存 |
| [`src/hangup-precipitation.ts`](src/hangup-precipitation.ts) | 挂断后非阻塞提取有效口语对话与口头约定并沉淀至记忆/搭子线索管线 |
| [`src/aliyun/preview.ts`](src/aliyun/preview.ts) | 试听参数校验与 `$DSH_HOME/avenlo-voice/previews/` 24 kHz WAV 磁盘缓存合成 |
| [`src/prompts.ts`](src/prompts.ts) | 实时语音提示词模板（`LIVE_INSTRUCTIONS_TEMPLATE`）、`VOICE_SESSION_SUMMARY_GUIDANCE` 与 `"Agent Final Message"` 封装 |
| [`src/client/index.tsx`](src/client/index.tsx) | 客户端插件（`avenlo-voice-client`）、`ctx.avenloVoice`、`/hear`（`LiveHear`）与 `/say`（`LiveSay`）命令视图、`LiveVoiceCloneDrawer` 及 `Ctrl+Shift+L` / `Esc` / `Space` 守卫 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

如需了解宿主凭据、组合包分层与会话消息语义，请继续阅读相邻文档。

- [Avenlo 包组总览](../README.zh.md)——同级 Avenlo 服务端包概览。
- [Base 组合包](../../bundle/base/README.zh.md)——默认挂载 `avenlo-voice` 的共享配置层。
- [配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-avenlo-voice)——自动生成的 `Config` 类型与默认值。
- [凭据子系统](../../../docs/subsystems/credentials.zh.md)——保存 `avenlo-voice/aliyun` 的宿主凭据存储。
- [会话子系统](../../../docs/subsystems/session.zh.md)——绑定会话的收件箱、steering（中途引导）、followup 与事件日志语义。

-----

<a id="model-experience"></a>
## 模型体验

### 绑定会话状态与语音输入

#### 模型看到什么

通话期间，绑定的 DSH 会话在 `<current_plugin_state>` 中收到会话内的 `avenlo-voice` 域状态 `{ active: true, provider: 'aliyun', phase, sessionId, mode: 'session-owned', spokenGuidance }`（上限 4096 字节）。每条最终转写带有 `{ kind: 'user', form: 'voice-final', callToken, transcriptId }`。旧会话记录中仍可读到 `avenlo-voice` 与 `dsh-livevoice` 交接。

#### Token 影响

本包不为绑定 DSH 智能体增加工具，也不向纯文本会话注入任何静态 `systemPrompt` 段落；仅在活跃通话期间附加不超过 4096 字节的 `avenlo-voice` JSON 状态（`session-owned` 模式自带 `spokenGuidance`）与普通 `voice-final` 用户消息。

#### KV Cache 影响

本包从不改写 DSH 会话的 `system/message`。通话阶段切换仅刷新 `runtime-context` 中的 `<current_plugin_state>`，挂断或卸载插件时立即清除并释放该域句柄；语音交互消息按顺序追加到会话历史中。

### 外部阿里云 Omni 实时语音会话

#### 模型看到什么

「Omni 实时识别」向百炼发送麦克风音频和启用输入转写的纯文本会话配置。宿主丢弃自动回复并请求百炼取消对应生成。「独立流式识别」将麦克风音频发给 `qwen-audio-3.1-asr-flash-streaming`。两种方式均将会话的简短答复交给 `cosyvoice-v3-flash` 合成。已保存的 Omni 音色可用于试听和自定义音色管理。

#### Token 影响

百炼独立计算音频服务用量。绑定 DSH 会话的模型只接收最终输入转写。

#### KV Cache 影响

与绑定 DSH 会话的 LLM 请求前缀相互独立。每次 Omni 通话收到 `session.created` 后发送 `session.update`，收到 `session.updated` 后才发送实时音频。Omni 音色试听沿用相同握手顺序，并通过文本提示请求音频。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

以下约束界定了 `@deepseek-ai/dsh-avenlo-voice` 当前的许可、传输与运行边界。

- **上游归属与包许可声明**——`package.json` 声明 `"license": "MIT"` 与公开发布配置；改编自 `aa2246740/dsh-livevoice` 的上游归属与再分发说明详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- **单宿主单通话限制与支持的传输方式**——`LiveCallRegistry` 在同一宿主内强制互斥单通通话（新建通话会先关闭前序通话）并要求绑定会话存在存活 Agent。实时通话支持阿里云百炼 WebSocket（`omni` 或 `asr-tts`）与 OpenAI 兼容 HTTP ASR/TTS（`openai-compatible.ts`），提醒与桌宠播报另支持免费微软 Edge 神经语音（`edge-whale-tts.ts`）与 Windows 本地 SAPI（`local-sapi-tts.ts`）兜底；Codex OAuth 与 WebRTC 信令已全部删除。
- 通话、复刻与试听需要百炼 API Key。Qwen 3.8 Omni 使用工作空间专属域名。ASR 和 TTS 合成使用对应地域的共享端点，已配置工作空间时，自定义播报音色请求附带工作空间 ID。试听合成限时 25 秒，自定义 TTS 音色状态查询的网络超时为 6 秒。每个试听缓存目录最多保留 64 个 WAV 文件和 32 MiB。
- **音频设备、系统权限与真实云端联调另行验收**——浏览器 Web Audio 采集与播放、macOS 麦克风签名授权、Windows 打包表现及真实百炼 WebSocket 联调需在具备真实凭据的窗口与设备验收中完成。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
