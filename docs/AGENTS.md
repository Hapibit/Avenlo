# AGENTS.md — The documentation standard

Defines document structure, Markdown tiers, writing rules, and `verify-doc-budgets` ceilings. Use [dsh-doc](../.agents/skills/dsh-doc/SKILL.md) for placement/audits and [dsh-prose-standard](../.agents/skills/dsh-prose-standard/SKILL.md) for coverage and editorial rules.

## Structure and tier taxonomy (one home per fact)

Scope follows tree position: document the subject in full, direct children by purpose/responsibility only, and link to the owning descendant for lower-level details (including tests/fixtures). Classify every doc as a tutorial (ordered by prerequisite and difficulty) or a reference (lookup without teaching sequence); separate or label mixed sections.

| Tier | Job | Does NOT belong there |
|---|---|---|
| Root `AGENTS.md` | Session-wide standing orders (1–3 lines each, linking their home) | Stories, worked examples, situational procedures, restated homes |
| Subtree `AGENTS.md` | Orders specific to that subtree | Repo-wide rules root `AGENTS.md` already carries |
| [architecture.md](architecture.md) | Ordered map: composition, core packages, loop, seams, extension points | Type definitions (→ subsystems), per-package detail (→ READMEs), status notes |
| [subsystems/](subsystems/README.md) | One reference page per subsystem: types, semantics, generated Cordis API | Behavior narration (→ architecture.md) |
| [defensive-patterns/](defensive-patterns/README.md) | Review-enforced bug-class and domain rules | Type definitions and semantics (→ subsystems) |
| [cookbook/](cookbook/adding-a-package.md) | Step-by-step how-tos with numbered verify steps | Package API catalogs and type definitions |
| [user/](user/index.md) | Product-facing guides for the documentation website | Generated tables, contributor procedures, decision history |
| Package README | Per-package contract: config, semantics, limitations, [Model Experience](cookbook/adding-a-package.md#4-write-the-package-readme) | JSDoc or generated-catalog restatement, other packages' concerns |
| [development.md](development.md) | Contributor setup, daily workflow, CI summary ([i18n contract](i18n/README.md)) | Check-by-check lists that drift from `package.json` |
| Generated references (`cordis-surface` in [subsystems/](subsystems/README.md), [Cordis API](cordis-api/context.md), [tool](tool-catalog.md), [config](config-catalog.md), [persistence](persistence-catalog.md), [module-graph](module-graph.md), [cli-help](cli-help.md)) | Freshness-gated English outputs regenerated from source; ZH pairs follow [pairing](i18n/README.md#scope-and-exclusions) | Hand edits to generated English regions |
| Skills (`.agents/skills/`) | Reusable workflows and decision standards | Product/runtime contracts (→ docs or source) |

## Writing rules

- **Current state only**: keep history in Git/PRs; link [session-format-status.md](session-format-status.md) for Session-format status and retain version numbers only for version-specific contracts or evidence.
- **One physical line per paragraph** (`verify-md-wrap`): use editor soft-wrap; code blocks, tables, and lists keep their formatting.
- **Executable types**: fenced `ts` blocks must compile (`doc-typecheck`); use ` ```ts type-equiv ` for pasted types/JSDoc and ` ```ts public-api ` for body-stripped classes, registered in the manifest ([mechanics](development.md#documenting-types-verbatim-ts-type-equiv)). Update the owning [subsystems page](subsystems/README.md) in the same change ([page scoping](../scripts/verify-subsystem-pages.ts)).
- **Bilingual pairs update together**: update EN and ZH in one pass using [terminology.md](i18n/terminology.md) and the [i18n contract](i18n/README.md), preserving untouched prose and re-recording pairing metadata.
- **Direct contracts, zero reasoning transcripts**: comments and JSDoc state behavior, failures, timing, ownership, exceptions, and consequences — not step-by-step narration or code restatement. Name exact checks, types, APIs, and actors instead of vague metaphors, and reserve `seam` for the defined capability ([dsh-prose-standard](../.agents/skills/dsh-prose-standard/SKILL.md)).
- **References**: use relative Markdown links for local files (`verify-md-links`) and tags or PR numbers for history; [verify-repository-references.ts](../scripts/verify-repository-references.ts) rejects commit SHAs and disallowed org URLs.

## Wordcount Budgets

`pnpm run verify-doc-budgets` enforces ceilings in [scripts/doc-budgets.manifest.json](../scripts/doc-budgets.manifest.json). When red: (1) relocate content to its owning tier, (2) condense, or (3) raise the ceiling only with PR justification. Ceilings are guardrails (keep ≥5% headroom when ratcheting down).

Cut these on sight ([dsh-doc](../.agents/skills/dsh-doc/SKILL.md)): duplicated rules, out-of-tier history, implementation-status annotations (`implemented!`, `future:`), hand-restated catalogs/JSDoc/inventories, reasoning transcripts, repeated sibling rationale, paragraph walls, and emphasis inflation.
