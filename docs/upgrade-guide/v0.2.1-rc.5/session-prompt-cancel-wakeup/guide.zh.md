---
kind: upgrade-guide
description: "跨越 session/cancel 停止窗口准入的提示词现在会唤醒会话并作为新一轮执行，而不再停留在空闲收件箱中。"
---

# 跨越 `session/cancel` 的提示词现在会自动唤醒执行

[English](guide.md) | 中文

## 变更

此前，当 `session/prompt` 正在解析 Agent 或接纳附件期间遇上 `session/cancel` 递增 `stopRevisions` 时，`SessionCommandController.prompt()` 会调用 `agent.inbox.append('next-turn', message)` 将消息留在队列中而不唤醒驱动器。该提示词会停留在 `next-turn` 收件箱中且会话保持 `idle`，直到下一次新提示词到达才会被一并带起。

现在 `SessionCommandController.prompt()` 改为调用 `agent.send(message, 'next-turn', true)`。跨越停止的提示词仍不暂存 Goal 网页授权并返回 `{ accepted: true }`；若会话已处于 `idle` 则立即启动新轮次，若当前取消尚未结算则在停止完成后自动唤醒执行。

## 迁移

1. 更新此前断言跨越停止的 `session/prompt` 会令 `agent.status === 'idle'` 且不发出模型请求的调用方与测试，改为预期该消息在 `session/cancel` 结算后自动开启新一轮。
2. 保持断言跨越停止准入的提示词不会获得 Goal 网页授权（`hasWebPromptAdmission` 为 `false`）。
3. 运行 `node node_modules/vitest/vitest.mjs run packages/api/session-controller/tests/remote-access.host.spec.ts` 验证行为一致。
