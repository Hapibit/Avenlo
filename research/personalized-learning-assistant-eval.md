# Personalized Learning Assistant Architecture & Seam Evaluation

> Anchored on [PRINCIPLES.md](../PRINCIPLES.md) (P1 static tool freeze & KV-Cache, P2 vendor neutrality, P4 single `AuxiliaryModel` + hard budget lock, P5 built-in capabilities with user toggles, P7 single shared contract & single SQLite source of truth, P8 empirical validation) and [GOALS.md](../GOALS.md) (G1–G5).

- **Cheapest Falsifying Check**: Run existing FSRS-6 & study review tests (`pnpm exec vitest run --maxWorkers=1 packages/avenlo/memory/tests/study-review-and-proposals-remote.spec.ts packages/client/ui-avenlo-memory/tests/daily-briefing-and-study-review.client.spec.tsx`) and directly inspect source seams across `memory`, `companion`, `knowledge`, `graph`, `explain`, `voice`, `pet`, and `qq`.
- **Evidence**:
  1. **Existing baseline green (Exit `0`)**: `2 files / 8 tests passed` (11.96s) — 21-parameter FSRS-6 (`packages/avenlo/memory/src/fsrs.ts`) and active-recall `StudyReviewModal` (masked -> reveal -> 4-rating -> mastery) already work today; `knowledge/src/mount.ts:121-131` already wires live answer-level citation verification.
  2. **6 exact broken seams falsifying "build a separate study plugin/DB"**:
     - `executeExplainReaction` (`memory/src/remote-backup-helpers.ts:271-275`) writes `aha` as `kind: 'template'`, while `isFsrsTrackedStudyRecord` (`memory/src/fsrs.ts:254-259`) only tracks `mistake | weak_concept`, silently dropping `aha` items from FSRS-6.
     - `index-prestep-hook.ts:423-424` gates `<study_review_due>` strictly on hardcoded Chinese regex keywords, and no read-only due-study query filter exists on `avenlo_memory_search`.
     - `graphFilePath` / `sourceDoc` anchors are dropped in transit across `companion/src/remote.ts:711-720`, `remote-ops.ts:11-33`, and `ui-avenlo-memory/src/client/mount.ts:593-605`.
     - `GraphInspector.tsx:155-162` dispatches `avenlo:open-knowledge-entry` with only `query`, dropping `libraryId`/`path`/`page`/`startLine`/`expectedSha256`.
     - `explain/src/tools.ts:102` and `companion/src/context.ts:36` globally forbid proactive quizzing; `GraphNodeView.tsx` does not render FSRS retrievability/urgency metadata; `memories.payload_json` lacks an SQLite expression index for `fsrs.nextReviewAt`.
     - Repo already registers 39 literal + 6 constant-exported `avenlo_*` tools, 6 `header.utilities` slots, and 9 `settings.section` slots — adding a new `preset-study` with new model tools or new header/settings slots would violate P1 and G4.
  3. **External learning-science evidence**: Bastani et al. (Wharton, 2024) documented a **-17% unassisted exam drop** ("crutch effect") under unconstrained AI answers; `SAFETUTORS` and `EDUFRAMETRAP` show soft prompts leak answers and fold under learner pushback; FSRS-6 outperforms DKT/population BKT on single-user cold-start personal knowledge bases.
- **Verdict**: adapt

## Must-Kill Rejected Approaches

- **MUST-KILL (DKT / Population-Fitted BKT)**: Fails catastrophically on single-user cold-start personal notes and PDFs without multi-student cohort matrices; re-evaluate only if a shared multi-user standardized item bank with >=10,000 responses is ever introduced.
- **MUST-KILL (Separate Learning SQLite Database)**: Violates P7 single source of truth and forks `memory`'s FSRS-6, tombstones, undo history, and QQ/voice projections; re-evaluate only if active study records exceed 50,000 and the `memories` expression index exceeds 10ms query latency.
- **MUST-KILL (Runtime Dynamic Tool Mutation / Rigid No-Escape-Hatch Socratic Lockout)**: Dynamic `tools[]` breaks KV-Cache (violates P1); rigid refusal without a "view full explanation + 1-click enqueue tomorrow's FSRS review" escape hatch drives learner abandonment.

## Locked Product & Architecture Decisions

1. **Top-level dedicated Sidebar "Study" Workbench** (`sidebar.panellist` `order: 22`, zero new header utilities or settings sections).
2. **Unified all-subject workflow**: local offline-OCR PDF/document grounding + interactive `explain` sandbox + `.graph.json` FSRS mastery projection + `memory` single SQLite source of truth.
3. **Gentle Scaffold + Graceful Escape Hatch** default pedagogy (`off` / `gentle-scaffold` / `strict-socratic`), zero net-new model tools (reuse `avenlo_memory_search` with `due_study_only`), and dedicated `bg:aux-study` sub-budget (`allowPrimaryFallback: false`).
