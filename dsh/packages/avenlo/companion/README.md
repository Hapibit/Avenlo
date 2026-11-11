---
description: "One Avenlo persona and bounded Session-scoped simulated companion state."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-companion

English | [中文](README.zh.md)

## Summary

This Host plugin owns one product persona at `$DSH_HOME/avenlo/companion/persona.json`, resolved with `dshHomePath`. Each live Agent gets an explicitly Session-scoped `avenlo-companion` domain and scoped tools. It never reads another plugin domain, registers a memory context or system section, calls a private model, or writes long-term memories.

## Persona and simulated state

The persistent record contains the chosen name, base description, expression style, growth opt-in and editable simulated traits. Neutral defaults do not inherit the reference package's profanity or relationship assumptions. `avenlo_companion_profile_set` changes this one record; currently live Sessions receive the same approved settings. `avenlo_companion_get` reads this package's own data.

`avenlo_companion_growth` enables, disables, adds, edits or removes simulated traits. Growth is disabled initially. The default stored bound is 12 entries and the default visible bound is 8, configurable through `maxGrowthEntries` (1–30) and `maxVisibleGrowthEntries` (1–12). Ranking preserves whole entries by pin, weight and freshness; additions report evicted identities. The visible appendix explicitly remains below the base persona and is not a real remembered experience.

`avenlo_companion_mood` changes only the invoking Session's current simulated label and bounded energy/warmth/calm values. It does not infer user emotions, preserve a mood history, or restart an old mood from disk. Agent and Host disposal release the registering fibers and domain values. Profile management checks the exact live root Agent; it is not delegated automatically to child tasks.

`maxSnapshotBytes` defaults to 16,384 and can be lowered to 512. The complete serialized domain entry, including domain and Session scope, is checked before committing a persona or mood update. Oversized updates preserve the previous value; text is not truncated during prompt assembly. Base descriptions, style text and traits also have explicit write limits.

## Source reuse

Pure field normalization, trait ranking and numerical mood updates are adapted from `dsh-dafeiyu-home@1.3.4` (`lib/persona.mjs`, `lib/persona-evolve.mjs`, `lib/sc/mood.mjs`). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). IO, old paths, ChatEngine, private generation, keyword mood detection and automatic diary/learning hooks are not imported. No runtime dependency on the reference package is installed.

## Model Experience

### Persona and current expression

#### What the model sees

The existing `plugin-state:current` provider projects this Session's `avenlo-companion` entry inside `<current_plugin_state>` in a runtime-context user message: bounded persona, selected simulated appendix and current simulated mood. Literal braces remain literal. There is no companion-owned context or section and the official identity and fixed teaching policy retain their existing owners.

#### Token effect

The complete domain is limited to 16 KiB or the lower configured value. This does not reserve the aggregate plane's token budget. No timer, keyword detector or background model creates traits, diaries or memories; changes come through explicit logic tools.

#### KV Cache effect

Persona and mood updates change the existing runtime-context projection. They do not rebuild the system head or change official Loop/compaction behavior. A future request reads the latest published current value.

## Known Limitations and Deferred Work

- This slice provides Host tools and state, not a persona editor UI, autonomous growth model, diary, voice or pet renderer.
- Mood is explicitly simulated and transient. A user-approved fictional record still does not become proof of a real shared event.
- The JSON file uses the standard writer lock and atomic replacement, whose utility does not guarantee fsync power-loss durability or Windows owner-only ACLs.
- An update whose atomic replacement has already started may finish after cancellation. The published persona follows the committed file; Stop does not roll back that configuration.
- A Host package is trusted code; the fiber API is not a malicious-plugin sandbox. Actual model behavior and Windows/Electron interaction require separate validation.
