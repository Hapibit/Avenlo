---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-19-avenlo-source-and-job-audit

English | [中文](2026-11-19-avenlo-source-and-job-audit.zh.md)

## Summary

Records additional Avenlo message sources, the final voice transcription form of user input, and the optional producer cleanup-failure count on job settlement.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The V4 codec and stored-event validator match the previous writer. The current reader accepts existing logs, and the previous V4 codec preserves these source extensions and the optional cleanup count. Host approval checks decide user authority independently of restored source data. The title logger continues to accept its single text-only request wrapper and can reference earlier final voice transcriptions as user input. An absent cleanup count means the producer did not report it.

<a id="verification"></a>
## Verification

The native V4 JSONL probe round-tripped 24 source values, title references, and job settlements with an absent or numeric cleanup count. It rejected retired plugin wrappers and incorrect title sources, and exercised trusted versus malformed source admission. The native source and developer admission, session title, and local jobs test files passed all 193 tests.

<a id="dev-note"></a>
## Dev Note

None.
