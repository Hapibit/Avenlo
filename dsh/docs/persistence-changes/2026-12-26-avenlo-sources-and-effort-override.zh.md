---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-26-avenlo-sources-and-effort-override

[English](2026-12-26-avenlo-sources-and-effort-override.md) | 中文

## 概述

确认仅记日志的 `request/effort-override` 会话事件以及 Avenlo 插件消息来源变体（`avenlo-companion-generation`、`avenlo-explain-self-repair`、`avenlo-memory`、`avenlo-pet`、`avenlo-pet-whisper`、`avenlo-voice`、`dsh-livevoice`，以及 `user` 来源上的语音终稿元数据）。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-26-avenlo-sources-and-effort-override
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "ed353ac501b84455ad9d18b48aac3a71bb909834b5f599fd05bd0d77fd5db334"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "d656d693ef5463c5fbcaeb556adbb95bac265c6d09b40cdb9a29f09518c20c4d"
    decision: same-version
  - root: "event:request/effort-override"
    previous: null
    after: "8d0790adfd4e8f4275f8df3a862558afa69bbcf09eeddd4d2e63c08fba4e517b"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "d2292638032f66e8c33a9a5820d5d7b1c2b65f44755b65e4a889f92ecc989f3e"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "a6a808e4a7eb6972eab7c46ff0709c4d5a812d72686df0376a42965f899c02b3"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

现有 v4 会话日志无需迁移即可继续读取与校验。`request/effort-override` 仅写入日志而不进入派生模型历史，旧版读取器可安全跳过。消息来源是开放的判别映射；不识别 Avenlo 来源类型的读取器仍按角色与内容还原消息，不依赖插件元数据，且现有变体语义均未改变。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/core/session/tests/effort-override-validation.spec.ts packages/core/agent-loop/tests/ephemeral-effort.spec.ts；pnpm run verify-persistence-catalog；pnpm run verify-persistence-changes；pnpm run verify-persistence-formats。

<a id="dev-note"></a>
## 开发备注

无。
