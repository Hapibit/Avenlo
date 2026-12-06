---
kind: upgrade-guide
description: "Prompts admitted across a session/cancel stop now wake the Session as a fresh turn instead of staying parked in idle."
---

# Prompts across `session/cancel` now wake and execute

English | [中文](guide.zh.md)

## Change

Previously, when `session/prompt` was resolving the Agent or admitting attachments while `session/cancel` incremented `stopRevisions`, `SessionCommandController.prompt()` appended the message with `agent.inbox.append('next-turn', message)` without waking the driver. The prompt stayed parked in the `next-turn` inbox with the Session `idle` until another prompt arrived.

`SessionCommandController.prompt()` now routes those stop-spanning prompts with `agent.send(message, 'next-turn', true)`. The prompt still omits Goal web authorization, returns `{ accepted: true }`, and either starts immediately if the Session is already `idle` or wakes as a fresh turn as soon as the in-flight cancellation settles.

## Migration

1. Update callers and tests that asserted a stop-spanning `session/prompt` leaves `agent.status === 'idle'` with zero model requests to expect the message to start a new turn once `session/cancel` settles.
2. Keep expecting Goal web authorization (`hasWebPromptAdmission`) to remain absent for prompts admitted across a stop.
3. Confirm by running `node node_modules/vitest/vitest.mjs run packages/api/session-controller/tests/remote-access.host.spec.ts`.
