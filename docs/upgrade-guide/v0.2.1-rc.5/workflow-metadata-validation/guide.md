---
kind: upgrade-guide
description: "Workflow metadata validation, model overrides, and child activity reporting changed."
---

# Workflow metadata, model overrides, and child activity

English | [中文](guide.zh.md)

## Change

When a `workflow` tool call contains an unknown field in `meta` or a `meta.phases` entry, tool argument validation rejects it before the workflow starts. The `tool/result` event's `data.error.code` changes from `META_INVALID` to `INVALID_ARGS` for this case. Direct `workflowEngine.start()` calls still report `META_INVALID` for unknown metadata fields. Valid metadata remains accepted.

The PTC workflow engine now checks the calling Session and the active visible subagent tool's model-selection policy before a script explicitly overrides a child provider or model. An override previously accepted without that authority is rejected; a call without an override still inherits the parent route.

When available, a foreground workflow result also carries optional `agentActivity` counts for observed failures and calls incomplete when the script settled, plus a separate `cleanupFailures` count for errors reported during host cleanup. The model-facing text and background job detail include these observations, or explicitly say they are unavailable. The activity counts do not say whether the script handled a failure, and a zero cleanup count does not certify that every provider resource stopped.

## Migration

1. Send only the documented `meta` and `meta.phases` fields. Put arbitrary script input in `args`, which still accepts arbitrary JSON object fields. See the [workflow tool reference](../../../../packages/workflow/tool-workflow/README.md).
2. If a `tool/result` consumer handles `META_INVALID` for unknown workflow metadata, also handle `INVALID_ARGS`. Retain `META_INVALID` handling for earlier versions and direct `workflowEngine.start()` errors.
3. Verify a tool call with an extra `meta` field and another with an extra phase field: each `tool/result` should carry `INVALID_ARGS` and start no workflow. Verify direct `workflowEngine.start()` still reports `META_INVALID`, then send valid metadata with an extra `args` field and confirm the script can return that field.
4. Consumers of structured foreground results should accept optional `agentActivity` and `cleanupFailures` fields. Treat a missing field as unknown, not as a zero count. Consumers parsing exact result or job-detail text must accommodate the added observations. A background completion notice reports status; obtain its return value with `job_output`.
5. Enable and allowlist an explicit child route in the active Session and preset before using a provider or model override with the PTC engine. For an inherited route, omit both overrides.
