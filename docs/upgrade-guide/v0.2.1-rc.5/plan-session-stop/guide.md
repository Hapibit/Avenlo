---
kind: upgrade-guide
description: "Plan mode restricts tool execution, and Session stop now reports whether owned work stopped."
---

# Plan mode and Session stop behavior

English | [中文](guide.zh.md)

## Change

Plan mode now denies tool execution unless the registered definition proves a read-only operation or an allowed user interaction. PTC deployments temporarily present native tools during planning; arbitrary `run_code` and unclassified tools fail closed. This changes the tool catalog and can invalidate cached prefixes. The guard trusts Host plugins and does not isolate malicious same-process code. The behavior of PTC programs already running when planning starts remains unverified.

`session/cancel` now waits for confirmed Session-owned work, preserves queued input, and may report unconfirmed or unowned work. Active Jobs with the same SessionId are included even when they belong to earlier Agent instances. A child Session stop requires its direct parent address and a verifiable live local Activation. Unrelated Sessions and Jobs without proven ownership, including unowned Jobs, are not targeted.

For a captured Job, `isProducerReportedForStop` must confirm that the original terminal `wait()` view identifies that Job and Session and the producer fulfilled `done`. A producer-reported `failed` outcome can confirm a stop. A rejected `done`, forced settlement, timeout, or unsupported provider remains unconfirmed; providers without this capability now fail closed even for `completed` or `killed` outcomes. Producer fulfillment is a release declaration, not independent verification of operating-system resources.

A stop receipt cannot establish the state of an untracked child or a removed unconfirmed Job. A reused JobId may hide later work from the stop transaction.

## Migration

1. Audit each trusted tool's entire execution and output path before declaring `planAccess` on its `ToolDefinition` or `defineTool` options. Leave it undeclared when read-only behavior cannot be established. Use the plan review or `/plan off` to leave planning before operations that require writes or delegation.
2. Await `session/cancel`. Treat `ownedStopped: true` as confirmation for captured owned work; inspect `unattributedActiveJobs` and `unconfirmedLateJobs`, and display `session/stop-unconfirmed` failures. An `accepted` receipt alone does not confirm all work stopped. For a live child, pass its `parentSessionId` with `sessionId`; if ownership or completion cannot be proved, surface the failure.
3. Verify with a planning call to a classified read, an unclassified or writing tool, and an approved exit. Verify Session stop with a running child and owned job, a queued user message, and an unrelated Session.
4. Custom `JobRegistry` providers must implement `isProducerReportedForStop(waitView, jobId, ownerSessionId)` using the original terminal `wait()` view, the exact Job execution, and the owning SessionId. Confirm only the first producer-fulfilled `done`; return false for copied or timed-out views, mismatched identities, rejected `done`, and forced settlements. Do not use Session logs or consuming `read()` output as proof. Preserve the original execution identity after removal or JobId reuse, and verify these cases together with producer-reported `completed`, `killed`, and `failed` outcomes.
