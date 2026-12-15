# AGENTS.md — The documentation standard

Defines Markdown tiers, writing rules, and `verify-doc-budgets` ceilings. Use [dsh-doc](../.agents/skills/dsh-doc/SKILL.md) for placement/audits and [dsh-prose-standard](../.agents/skills/dsh-prose-standard/SKILL.md) for editorial judgment.

## Structure and tier taxonomy (one home per fact)

Document the subject itself, summarize direct children by responsibility, and link descendants for details (including tests/fixtures). Classify each doc as tutorial (ordered by prerequisite) or reference (lookup without sequence); separate or label mixed parts.

| Tier | Job | Does NOT belong there |
|---|---|---|
| Root `AGENTS.md` | Session-wide orders (1–3 lines, linked home) | Stories, examples, procedures, restated homes |
| Subtree `AGENTS.md` | Subtree-specific orders | Rules root `AGENTS.md` already carries |
| [architecture.md](architecture.md) | Composition, core packages, loop, seams, extension map | Types (→ subsystems), package detail (→ READMEs), status notes |
| [subsystems/](subsystems/README.md) | Per-subsystem reference: types, semantics, Cordis API | Behavior narration (→ architecture.md) |
| [defensive-patterns/](defensive-patterns/README.md) | Review-enforced bug-class and domain rules | Types and semantics (→ subsystems) |
| [cookbook/](cookbook/adding-a-package.md) | Step-by-step how-tos with verify steps | API catalogs and type definitions |
| [user/](user/index.md) | Website product guides | Generated tables, contributor procedures, history |
| Package README | Contract, config, limitations, [Model Experience](cookbook/adding-a-package.md#4-write-the-package-readme) | JSDoc/catalog restatement, other packages |
| [development.md](development.md) | Setup, workflow, CI summary ([i18n](i18n/README.md)) | Check lists drifting from `package.json` |
| Generated refs ([subsystems/](subsystems/README.md) `cordis-surface`, [Cordis API](cordis-api/context.md), `*-catalog.md`, [module-graph](module-graph.md), [cli-help](cli-help.md)) | Freshness-gated English outputs; ZH via [pairing](i18n/README.md#scope-and-exclusions) | Hand edits to generated English regions |
| Skills (`.agents/skills/`) | Reusable workflows and standards | Product/runtime contracts (→ docs/source) |

## Writing rules

- **Current state only**: keep history in Git/PRs; link [session-format-status.md](session-format-status.md) for Session-format status and retain versions only for version-specific contracts/evidence.
- **Executable types & subsystems**: fenced `ts` blocks compile (`doc-typecheck`); use `ts type-equiv` for pasted types/JSDoc and `ts public-api` for body-stripped classes ([mechanics](development.md#documenting-types-verbatim-ts-type-equiv)), and update the owning [subsystems page](subsystems/README.md) in the same change (`verify-subsystem-pages.ts` checks group pages only).
- **Bilingual pairs**: update EN/ZH in one pass per [terminology.md](i18n/terminology.md) and [i18n/README.md](i18n/README.md), keeping untouched prose intact and re-recording pairing metadata.
- **Direct contracts, zero slop**: comments/JSDoc state behavior, failures, timing, ownership, exceptions, and consequences — zero reasoning transcripts or code restatement; name exact checks, types, APIs, and actors, and reserve `seam` for the defined capability ([dsh-prose-standard](../.agents/skills/dsh-prose-standard/SKILL.md)).
- **Formatting & refs**: one physical line per paragraph (`verify-md-wrap`), relative local links (`verify-md-links`), and cite tags/PRs rather than commit SHAs or disallowed org URLs (`verify-repository-references.ts`).

## Wordcount Budgets

`pnpm run verify-doc-budgets` checks [scripts/doc-budgets.manifest.json](../scripts/doc-budgets.manifest.json). When red: (1) relocate to owning tier, (2) condense, or (3) raise only with PR justification (keep >=5% headroom when ratcheting down).

Cut on sight ([dsh-doc](../.agents/skills/dsh-doc/SKILL.md)): duplicated rules, out-of-tier history, status annotations, restated catalogs/JSDoc, reasoning transcripts, repeated sibling rationale, paragraph walls, and emphasis inflation.
