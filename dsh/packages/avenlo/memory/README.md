---
description: "Avenlo bounded recent events and user-approved local memories."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-memory

English | [中文](README.zh.md)

## Summary

One Host plugin owns `$DSH_HOME/avenlo/memory/memories.json` and `recent.json`, resolved by `dshHomePath`. It registers one synchronous `avenlo-memory:recent` context at order 230 with `required: true` and `interpolate: false`. It uses the existing Session, Loop and compaction implementation; it does not use an `agent/request` prefetch, another context injector, a private model or a message-format change.

## Ownership and writes

The long-term file owns drafts, three memory categories (`user_fact`, `ai_background`, `shared_experience`), approval records, fact identities and persistent replacement/derived invalidation links. A draft is not searchable and is not automatically added to recent context. Corrections and derived invalidation commit together in that file. Deleting a replacement cannot reactivate an old value. Recent readers consult this same validity source before returning referenced notes.

`avenlo_memory_draft`, `avenlo_memory_review`, `avenlo_memory_search`, `avenlo_memory_forget` and `avenlo_recent_note` are registered per live Agent and removed on unload. Their execution checks the exact calling root Agent; child tasks do not automatically acquire the memory store. Sources bind to the calling Session's real task input. Nature distinguishes reported, observed and fictional content; user approval authorizes retention and does not establish factual truth.

The Host calls `userQuestions.ask()` directly with the exact reviewed draft batch. One answer may approve all, reject all or approve selected entries; unselected entries remain drafts. Missing answerers, cancellation before atomic work starts, wrong question identities, ambiguous options and free-text claims cannot approve records. No model argument can supply an approval result. `MemoryHost.confirm(ids)` and `reject(ids)` are independently testable without a Client. The shipped question UI is reused; this package adds no Client or remote API.

## Recent events

Callers provide short notes rather than copied transcript messages. Notes retain source Session/event positions and explicit `session` or `shared` visibility. A reader omits its own still-visible source; another permitted root Session can receive shared notes. `session/event` follows exact compaction `shadowedSeqs`, waits for the actual surface replacement and records prepared notes; it never generates a new summary. `turn/end` only prunes and enforces bounds.

`maxRecentItems` defaults to 8 and can be lowered to 1. `maxRecentBytes` defaults to 2048 UTF-8 bytes and can be lowered to 64. The complete XML-wrapped JSON context, including metadata, fits the limit. Whole old notes are evicted; one oversized note is rejected without replacing the previous value. `writeRecent(writer, note)` accepts an explicitly supplied write-only `RecentWriter`; it does not discover a hidden singleton or give other packages long-term reads. Future product composition must pass that capability deliberately.

## Model Experience

### Recent context and retrieval

#### What the model sees

The corresponding live root Agent receives `<recent_memory>` in the official runtime-context user message. Empty or diagnostic assemblies emit no recent text. Long-term content arrives only through tools after approval; current companion state is owned by its separate package and the existing plugin-state provider.

#### Token effect

Recent text has a complete 2048-byte maximum, which is a byte bound rather than a token reservation. Tool retrieval returns at most 20 approved records and defaults to 5. No automatic summarization, embedding or additional model request runs in this package. The initial search is keyword/full-text substring matching; semantic retrieval remains later product work.

#### KV Cache effect

The system head is not rewritten. The existing runtime-context refresh rereads the committed in-memory recent snapshot on every Loop attempt, including overflow retries. Official compaction can shadow an old context message; the next request projects the retained notes again.

## Known Limitations and Deferred Work

- JSON storage scans local records; semantic embeddings, a memory workbench and automatic consolidation are outside this slice.
- Writer locks and atomic single-file replacement protect read-modify-write. The underlying utility does not guarantee fsync power-loss durability. Cross-process writers merge on writes, but this Host's live projection is not a cross-process hot-reload protocol.
- Cancellation stops queued work and lock acquisition before atomic work starts. Once the atomic utility has been called, it may still commit; a successful write publishes the corresponding committed view. Stop does not revoke an already recorded approval; use explicit forgetting to invalidate retained facts.
- The configured question answerer is trusted to represent the user. This is not a sandbox against malicious Host code, file edits or a deliberately automated answerer.
- Invalidation excludes records and referenced notes from future store reads; it does not erase historical Session messages, compaction summaries or data already sent to a remote model.
- UI behavior, real provider responses and installation packaging remain separate acceptance surfaces.
