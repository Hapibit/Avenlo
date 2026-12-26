---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-26-avenlo-sources-and-effort-override

English | [中文](2026-12-26-avenlo-sources-and-effort-override.zh.md)

## Summary

Acknowledges the log-only `request/effort-override` session event and the Avenlo plugin message-source variants (`avenlo-companion-generation`, `avenlo-explain-self-repair`, `avenlo-memory`, `avenlo-pet`, `avenlo-pet-whisper`, `avenlo-voice`, `dsh-livevoice`, and voice-final metadata on `user`).

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing v4 session logs remain valid and readable without migration. `request/effort-override` is log-only and never enters derived model history, so older readers safely skip it. Message sources are an open discriminated map; readers that do not recognize an Avenlo source kind still derive the message by role and content without requiring its plugin metadata, and no existing variant changes meaning.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/core/session/tests/effort-override-validation.spec.ts packages/core/agent-loop/tests/ephemeral-effort.spec.ts; pnpm run verify-persistence-catalog; pnpm run verify-persistence-changes; pnpm run verify-persistence-formats.

<a id="dev-note"></a>
## Dev Note

None.
