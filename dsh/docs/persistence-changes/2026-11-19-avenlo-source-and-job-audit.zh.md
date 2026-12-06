---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-19-avenlo-source-and-job-audit

[English](2026-11-19-avenlo-source-and-job-audit.md) | 中文

## 概述

记录 Avenlo 的新增消息来源、用户最终语音转写形式和任务结束时可选的清理失败计数。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-19-avenlo-source-and-job-audit
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-10-13-user-rpc-principal"
    after: "f908616a7ca90dd4cdbdb87162bf5c9b6ed8c983691f27d2db8d7a8be7e3cf6c"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-10-13-user-rpc-principal"
    after: "96cefe5300a4186c37a19928d8a68ab21319b1163f84c2a81cdb20eabd79c9b4"
    decision: same-version
  - root: "event:job/settled"
    previous: "2026-09-30-job-session-lifecycle"
    after: "b8ce90babe36ce832dc08fa68d98d49cfe1386aa72cd5ddfe3317bb0a7a80c6a"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-10-13-user-rpc-principal"
    after: "d2fef71dd29ec03f9ce713e4448a75428ac809a4d4c3f7980423c04c7ec886a5"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-10-13-user-rpc-principal"
    after: "7c31392c910bc1fa8ac932f531caf9ffa33142960d70d59350563deb5adb28c3"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

V4 编解码器和持久事件校验器与前一写入版本一致。当前读端可加载已有日志，前一版 V4 编解码器也能保留新增来源和可选的清理计数。恢复字段后仍由 Host 的确认检查判定用户权限。标题请求仅接收原有的单条纯文本请求包装，其引用可以指向较早的最终语音转写。清理计数缺失表示生产方未报告。

<a id="verification"></a>
## 验证

原生 V4 JSONL 夹具往返保留了 24 个来源值、标题输入引用以及清理计数缺失和带数值的任务结束记录，拒绝了退役的插件来源包装和不合法的标题来源，并覆盖了来源授权与畸形输入。原生来源和开发者消息准入、会话标题与本地任务的四个测试文件共 193 项通过。

<a id="dev-note"></a>
## 开发备注

无。
