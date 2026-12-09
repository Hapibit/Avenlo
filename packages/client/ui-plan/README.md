---
description: "Plan-mode controls for the Web GUI: the persistent composer plan toggle, submitted-plan transcript cards, and sidebar Markdown previews with revision feedback; for users and maintainers of plan mode."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-plan

English | [中文](README.zh.md)

## Summary

Plan mode lets you review a plan before implementation. Enter or leave plan mode from the persistent composer toggle (`PlanChip` in `PlanModeControl.tsx`) or via `/plan` and `/plan off`. Submitted plans open automatically in the right sidebar for review (with an inline `.feedbackBar` for sending revision notes back to the session) and remain available from cards in the completed Turn’s final artifact area after approval, rejection, or dismissal. Reopening a plan focuses its existing tab, and browser reload restores the document from Session history.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin alongside `ui-conversation` and `dsh-plan-mode`; `PlanChip` (`PlanModeControl.tsx`) then occupies the composer's plan seat to the right of the access-mode control whenever the host composes the `plan` capability. Toggle plan mode directly with the composer button (`enterPlanMode` / `exitPlanMode`) or through `/plan` and `/plan off` in the command path.

### What the chip shows

Whenever the host publishes a `plan` projection, the seat renders a persistent toggle button (`aria-pressed={effectiveTarget}`, `data-plan-active="true" | "false"`). When inactive, it renders in its idle state with the plan glyph and "Plan" label and clicking executes `/plan` (`enterPlanMode`). When active (or pending entry), it highlights as the active "Plan" button — swapping the plan glyph for a circled cross while the enabled button is hovered or keyboard-focused — and clicking executes `/plan off` (`exitPlanMode`). When plan mode is inherited solely from a parent session (`inheritedActive` without own activation), the toggle stays pressed (`aria-pressed="true"`) and disabled with inherited tooltip and accessible text directing the user to turn it off in the parent session. Only a host without plan mode, or a Draft with no session (`plan === undefined`), leaves the seat empty. While plan mode is the effective target, the composer textarea's placeholder switches to the plan-task hint — "describe your task to generate plan" — unless the owning surface supplies its own placeholder.

### Reading submitted plans

When a Turn ends, each submitted plan appears in its final artifact area, using the file-delivery card treatment with a Markdown icon, title, and Open action. A pending plan opens automatically once per submission in the current browser session. Closing it stays effective across review remounts; a new submission opens its own plan. Historical cards open only when clicked. Use the card or review strip’s View full plan link to read the complete Markdown. Plan tabs show a plain text file icon. Different submissions retain separate tabs; the review buttons alone decide whether implementation may begin.

When `submitFeedback` is injected, `PlanPreview` also renders a `.feedbackBar` form at the bottom of the sidebar preview tab: users can enter revision notes and submit **Send notes** to queue a formatted feedback message (`Revision notes for plan "{title}": {feedback}`) back to the owning session via `remote.session.prompt`, with inline sent or error status feedback (`role="status"`).

A review without a logged invocation also opens automatically. Its complete text lives only in the tab’s navigation memory, and the pending review card can reopen it. Reloading the page loses that text; an expired preview directs the user back to a pending review. Plans opened from an embedded child conversation use the visible sidebar while retaining the child’s address for document reads.

### Failures

Admission failures (`matched: false`, business errors, transport faults) on either entering or leaving plan mode surface as an inline error (`Failed to enter plan mode` / `Failed to exit plan mode`, with the failure detail in `title`), and the toggle stays on the host projection's state.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The persistent toggle (`PlanChip` in `PlanModeControl.tsx`) occupies the conversation-declared `conversation.input.plan` single seat; the node half is an empty apply (the roster row). Reads ride the generic projection pair through the standard-kit `useProjection`: `ownTarget` is `pending ? !active : active` and `effectiveTarget` resolves `plan.effectiveActive ?? (ownTarget || plan.inheritedActive === true)` — a folded host value, not client optimism, so an arriving frame corrects the toggle either way. Pure parent inheritance (`inheritedActive && !ownTarget`) disables the button so child sessions never dispatch a no-op exit. The seat's injected face (`PlanChipInjected`) carries two verbs — `enterPlanMode` (`/plan`) and `exitPlanMode` (`/plan off`) — executed through `ctx.remote.commands.execute` and mapping admission failures to an inline error line. The sidebar preview's injected face (`PlanPreviewInjected`) supplies `submitFeedback`, which queues revision notes from `.feedbackBar` through `ctx.remote.session.prompt` (`mode: 'queue'`). The placeholder and hint text live in ui-conversation's `conversation` locale namespace and are shared verbatim with the claimed `/plan` command hint.

Plan cards derive from native `tool/call` or PTC dispatch arguments through a Conversation Definition, with each invocation’s resolved Turn location. They contribute to the additive `conversation.chat.turnTail` list alongside file deliveries. The plan resource address identifies the invocation and its complete ordinary or direct-parent subagent Session address; its provider reads existing Session history, including older pages, without storing document text in sidebar layout. The question plugin owns the review action slot and supplies its request key, complete text, and optional invocation identity. The automatic open reads `ctx.sidebarRight.mounted` through a bound hook and runs once a Session is on screen: the Sidebar names the returning Session before the commit that mounts the review renders, so a review that arrived while a global panel or another Session was on screen opens from that commit's effect. The historical decision explains why review lifetime and document lifetime remain separate. Subagent plan addresses also preserve unknown mode so history reads can resolve the child descriptor.

The framework-bound `usePlans(turn)` exposes only submitted-plan data for that Turn. Chat indexes membership on Node updates and orders this collection when read; card rendering neither scans the transcript nor subscribes to other Turns or Node kinds.

Submitted-plan cards follow the [file-card family](../../../docs/ui-radius.md#radius-scale) for their radius and icon-tile material.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the plan surface is not enough. They move from the chip to the plan-mode domain and the composer shell.

- [dsh-plan-mode](../../plan/plan-mode/README.md) — owns plan mode, the `/plan` command, the projection, and the policy section.
- [ui-conversation](../ui-conversation/README.md) — declares the composer's `conversation.input.plan` seat and the placeholder locale keys.
- [Tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-plan-mode) — the `exit_plan_mode` tool schema the model uses to leave plan mode.
- [Client package map](../README.md) — adjacent browser UI packages.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the `/plan` and `/plan off` command lines the toggle dispatches and the revision-note prompts `PlanPreview`'s `.feedbackBar` queues via `remote.session.prompt`: `dsh-plan-mode` owns the model-visible policy section, the exit-tool schema, and the logged state those commands drive.

#### KV Cache effect

Entering or leaving plan mode changes the active `plan:policy` system-prompt section and therefore the request prefix; the toggle itself adds no prompt content.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define the current plan toggle and preview controls. They are current package constraints, not a plan-mode comparison or a task backlog.

- **Plan mode is guidance, not an execution sandbox** — deployments that require enforced read-only planning must compose the independent sandbox and approval policies.
- **The toggle belongs to the default composer** — a pending whole-composer interaction such as plan review temporarily replaces the InputBar and its toggle.
- **Inherited parent plan mode is read-only in child sessions** — when plan mode is inherited solely from a parent session, the toggle stays pressed and disabled so child sessions cannot dispatch a no-op exit; turn it off in the parent session.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
