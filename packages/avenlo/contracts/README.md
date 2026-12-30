---
description: "Shared zero-dependency SQLite schemas, tombstone hashing primitives, service ports, and runtime guards for Avenlo packages."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-contracts

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-avenlo-contracts` is a zero-dependency leaf contract package shared by Avenlo Host packages (`memory`, `companion`, `pet`, and `qq`). It owns the single source of truth for shared SQLite DDL (`am_budget`, `am_state`, `am_credit`, and `memory_tombstones`), daily auxiliary-model budget window constants, zero-plaintext tombstone normalization and SHA-256/shingle hashing (handling both half-width `:` and full-width `：` speaker prefixes while preserving URLs), minimal service port interfaces (`AvenloCoreDbPort`, `SharedLocalEmbeddingPort`, `AuxiliaryBudgetWindowState`), and runtime safety guards (`isPlainRecord`, `sliceUtf16Safe`, `hasBlockedWindowsDevicePrefix`).

## Table of Contents

- [Exports](#exports)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="exports"></a>
## Exports

- `src/schema.ts`: `AM_BUDGET_TABLE_SQL`, `AM_BUDGET_SCHEMA_SQL`, `MEMORY_TOMBSTONES_TABLE_SQL`, `SHARED_AUX_BUDGET_WINDOW_PREFIX`, `SHARED_AUX_CALLS_WINDOW_PREFIX`, `SHARED_AUX_COMPANION_WINDOW_PREFIX`, `SHARED_AUX_DEFAULT_TOKEN_GRANT`, `utcDay`
- `src/tombstone.ts`: `SPEAKER_PREFIX_RE`, `stripLeadingSpeakerPrefixes`, `canonicalFactText`, `normalizeForTombstoneHash`, `computeTombstoneContentHash`, `shingleDigestHex`, `extractTombstoneShingleDigests`
- `src/ports.ts`: `AvenloCoreDomain`, `AvenloCoreDomainEvent`, `AvenloCoreDomainListener`, `AvenloCoreDbReadOnlyPort`, `AvenloCoreDbPort`, `SharedLocalEmbeddingResult`, `SharedLocalEmbeddingPort`, `AuxiliaryBudgetWindowState`, `isAvenloCoreDbReadOnlyPort`, `isAvenloCoreDbPort`
- `src/guards.ts`: `isPlainRecord`, `sliceUtf16Safe`, `hasBlockedWindowsDevicePrefix`

<a id="model-experience"></a>
## Model Experience

None, as this package exports stateless contracts and pure helpers only; nothing here reaches a model request.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- This package holds stateless contracts and pure Node built-in helpers only; it does not open SQLite connections, register Cordis services, or migrate existing database files.
- Speaker-prefix stripping uses a bounded regex for single-line leading labels up to 32 characters and preserves `http://` and `https://` URLs; arbitrary prose starting with a short label followed by a colon is treated as a speaker prefix.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
