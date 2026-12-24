---
description: "Avenlo graph file Host plugin providing workspace/global .graph.json read/write/patch/material tools, isomorphic compound layout, and root-Session selection projection."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-graph

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-avenlo-graph` provides `.graph.json` read, full-write, incremental-patch, and node-material tools (`avenlo_graph_read`, `avenlo_graph_write`, `avenlo_graph_patch`, `avenlo_graph_read_material`), exports the zero-dependency `./compound-layout` DAG engine and `./memory-projection` topology projector, and projects per-root-Session `avenlo-graph-selection` state plus canvas write notifications. Sessions without a workspace fall back to `$DSH_HOME/avenlo/graphs`. Writes check SHA-256 `expected_hash` inside a cross-process lock before atomic replacement; subagents share root notifications without separate selection domains, and `avenloGraph` exposes owner-only Remote I/O with no separate graph database.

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

Mount this plugin alongside `pluginState`, `agents`, and `tools` when an Agent composition needs `.graph.json` co-editing and selection awareness. The shared [`@deepseek-ai/dsh-base`](../../bundle/base/README.md) bundle already includes the `avenlo-graph` row.

### When to choose it

Choose `@deepseek-ai/dsh-avenlo-graph` when the model and the user co-edit structured `.graph.json` files inside the Session working directory with conflict detection and live selection context. Use [`@deepseek-ai/dsh-avenlo-explain`](../explain/README.md) instead when you only need self-contained inline HTML explanation cards inside `tool/result` metadata without workspace files.

### Minimal configuration

This plugin declares no Cordis configuration keys; mount it after `pluginState` in `cordis.yml`:

```yaml
- name: '@deepseek-ai/dsh-plugin-state'
- name: '@deepseek-ai/dsh-avenlo-graph'
```

Every live Agent receives `avenlo_graph_read` (`planAccess: 'read'`), `avenlo_graph_read_material` (`planAccess: 'read'`, concurrency-safe, reading one node's material text, workspace attachment excerpts, and linked local source snippets), `avenlo_graph_write`, and `avenlo_graph_patch` (1–100 structured `add_node` / `update_node` / `remove_node` / `add_edge` / `update_edge` / `remove_edge` / `set_meta` operations via `src/patch.ts`, preserving unmodified nodes, coordinates, attachments, and extension fields while pruning dangling edges on `remove_node`). Tools resolve against the Session's explicit workspace directory, or fall back automatically to `defaultGlobalGraphDirectory` (`$DSH_HOME/avenlo/graphs`, or `~/.dsh/avenlo/graphs`) for pure-learning sessions without an open workspace (never falling back to Host deployment `workingDirectory.defaultDirectory`). They verify canonical containment via `realpath` and `lstat`, enforce a 2 MiB ceiling, and accept `.graph.json` or `.json` files validated by `parseGraphJson`. When a file exceeds 128 KiB (or `summary_only` is set), `avenlo_graph_read` returns a structural index with the exact full-file `hash` so models can make targeted edits via `avenlo_graph_patch` or inspect individual nodes via `avenlo_graph_read_material`.

The `avenlo_graph_write` and `avenlo_graph_patch` tool descriptions carry the complete editable-graph operational rules (keeping `systemPrompt` sections byte-identical across deferred tool activation and forbidding raw Mermaid/SVG fallback). They direct explicit new-graph requests to `.avenlo/graphs/<topic>.graph.json`. Requests to edit the current graph target the current Session's projected `graph.filePath`; selection controls the edit scope, and an empty selection keeps the same file target. Read the latest content and hash before editing, preserve unrelated nodes, edges, coordinates, and user changes, and resolve unsaved edits or a missing binding before writing. For tool writes with omitted coordinates, `src/compound-layout.ts` (also published at `@deepseek-ai/dsh-avenlo-graph/compound-layout` as a zero-dependency, browser-safe isomorphic DAG layout engine exporting `layoutCompoundGraph` and `defaultNodeBox` with `LR`/`TB`/`auto` directions and `frame` grouping) computes non-overlapping positions. Explicit finite coordinates and other graph fields are preserved. Graph files on disk and writes from the owner UI still require both coordinates.

### Concurrency, selection, and Remote API

`avenlo_graph_write` and `avenlo_graph_patch` require the exact `expected_hash` returned by `avenlo_graph_read` whenever the target already exists (`avenlo_graph_write` omits it only to create a new file; `avenlo_graph_patch` always requires it and returns the updated SHA-256 `hash`). Under `withFileLock`, the writer checks existence or compares the on-disk SHA-256 before `writeFileAtomic`. After a conflict, read the current file and merge the changes before attempting another write. Successful tool writes queue a `{ filePath, sha256, updatedAt }` event on the owning root Session when both Sessions share a working directory (up to 32 entries).

The Host attaches the `avenlo-graph-selection` `pluginState` domain (12 KiB ceiling) exclusively to live root Agents (`ctx.agents.roots()`). The authenticated owner UI consumes `GraphUiRemote` (`ctx.avenloGraphUi`, namespace `avenloGraph`) via `update`, `clear`, `current`, `watch`, `watchWrites`, `readGraph`, `writeGraph`, `listGraphs`, `listGraphSummaries` (sorted metadata summaries with `filePath`, `name`, `graphType`, `parentGraph`, `parentNodeId`, `nodeCount`, `edgeCount`, and `updatedAt`), `createChildGraph` (atomically creates or idempotently reuses a linked child `.graph.json` under `.avenlo/graphs/` using deterministic sorted file locks and updates both `parentGraph`/`parentNodeId` and the parent node's `childGraph`), `storeAttachment`, `readAttachment`, and `prepareEdit`; every Remote call verifies both `principal.kind === 'owner'` and a live root `sessionId`.

`storeAttachment` and `readAttachment` use the native attachment provider for original bytes up to 8 MiB. The provider's file alias is scoped to the canonical graph workspace. Reads verify the current workspace and the native provider checks the original digest and length. Attachment references are local to the Host that stored their content.

`prepareEdit` issues a short-lived ticket for a graph path, workspace and on-disk hash. The graph tools resolve the ticket from actual user input in the open root Session turn and enforce the prepared file and hash for that turn. Tickets expire when their Host Session is replaced. A prepared edit can write only its original revision and must be prepared again if the file changes.

Deselect with `update`, sending an empty selection while retaining the graph binding. `clear` removes the entire graph and selection projection. The bound `graph.workspaceId` is the canonical working directory's 64-digit hexadecimal SHA-256, normalized to lowercase and projected only with a valid `graph.filePath`. When a tool target matches that path, both reads and writes require a verified workspace identity. Rebind the graph to a file in the current workspace to resume editing an older or mismatched binding. Other graph paths still resolve within the current working directory. Because the plugin appends zero `systemPrompt` sections and keeps all editing rules on the tool descriptions and required `plugin-state` context, even `complete: true` personas receive the complete graph contract without mutating cached prompt prefixes.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section summarizes the runtime ownership and validation architecture; the complete contract is covered in [Use this package](#use-this-package).

### Design concept

[`apply`](src/index.ts) registers `GraphUiRemote` on the plugin fiber, attaches `avenlo-graph-selection` domains only for live root Agents, and installs `avenlo_graph_read`, `avenlo_graph_write`, `avenlo_graph_patch`, and `avenlo_graph_read_material` on every live Agent. For a delegated write, `resolveRootSessionId` walks runtime ownership first, then follows a subagent header's parent Session to another live Agent when its runtime creator is unavailable. `GraphSelectionRegistry` holds the domain, selection revisions, and write queue for each root Session. Agent disposal or plugin unload clears the domain and queue.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry (`avenlo-graph`): root-Session resolution, domain attach/detach, `defaultGlobalGraphDirectory` export, and tool registration |
| [`src/tools.ts`](src/tools.ts) | `avenlo_graph_read`, `avenlo_graph_write`, `avenlo_graph_patch`, `avenlo_graph_read_material`, `defaultGlobalGraphDirectory`, canonical `realpath` boundary checks, and locked atomic writes |
| [`src/patch.ts`](src/patch.ts) | Structured incremental patch engine (`MAX_GRAPH_PATCH_OPS = 100`) preserving unmodified nodes, coordinates, attachments, and extension fields |
| [`src/compound-layout.ts`](src/compound-layout.ts) | Zero-dependency isomorphic compound DAG layout engine (`./compound-layout`) shared by Host tools and client workbenches |
| [`src/memory-projection.ts`](src/memory-projection.ts) | Zero-dependency isomorphic memory-to-graph visual projection (`./memory-projection`) emitting compound scene/topic frames, CaMeL trust/freshness metadata, and deterministic layout |
| [`src/graph-file.ts`](src/graph-file.ts) | Pure `parseGraphJson` schema validation (`format`, `version`, `graphType`, nodes, edges, `sources`, `certainty`) |
| [`src/selection.ts`](src/selection.ts) | `GraphSelectionRegistry`, normalization, 12 KiB `pluginState` domain, and 32-entry write-event streams |
| [`src/selection-types.ts`](src/selection-types.ts) | Shared pure JSON selection, graph-type, shape, edge-kind, and write-event type declarations |
| [`src/remote.ts`](src/remote.ts) | Owner-only `GraphUiRemote` (`avenloGraph`) for selection sync, write streams, `listGraphSummaries`, `createChildGraph`, attachments, and workspace graph I/O |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these adjacent documents for host composition, tool guards, and Remote transport details.

- [Avenlo package group](../README.md) — overview of sibling Avenlo server packages.
- [Base bundle](../../bundle/base/README.md) — shared profile composition that mounts `avenlo-graph`.
- [Tools subsystem](../../../docs/subsystems/tools.md) — tool registration, Plan Mode gating, and tool guards.
- [Typert subsystem](../../../docs/subsystems/typert.md) — generated Remote contracts and client bindings.

-----

<a id="model-experience"></a>
## Model Experience

### Graph tools and selection projection

#### What the model sees

The `avenlo-graph-selection` snapshot in `<current_plugin_state>` includes graph name, optional `graphType`, dirty and saved flags, counts, and a bounded node and edge selection. A bound workspace file can contribute a validated relative `graph.filePath` within the same 12 KiB domain limit. The root Session projects this live domain to its delegated subagents. Independent root Sessions have their own domains.

#### Token effect

`avenlo_graph_read` returns full validated JSON text up to 128 KiB (or a compact structural index above 128 KiB / with `summary_only`, max file size 2 MiB) plus its SHA-256 `hash`. `avenlo_graph_read_material` fetches bounded material and local source excerpts for a single `node_id`. `avenlo_graph_write` returns the node and edge counts and relative path in one line, and `avenlo_graph_patch` applies up to 100 targeted edits without rewriting the full JSON payload and returns the new `hash`.

#### KV Cache effect

The package registers no `system/message` sections and keeps tool definitions constant across the Agent lifetime. Selection updates replace only `<current_plugin_state>` in `runtime-context` per step and overflow retry without rewriting earlier message history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These constraints define the current boundaries of the Host graph package.

- **Workspace boundary and 2 MiB ceiling** — graph operations require a project directory and reject symlinks, junctions escaping the workspace, and payloads over 2 MiB.
- **Optimistic hash checks and canvas merges** — the Host requires the latest `expected_hash` for replacement. The canvas merges new external content with local edits. When edits conflict, the user can preview and apply non-conflicting changes while retaining their own edits in the conflicting fields.
- **In-memory selection and bounded write queue** — `avenlo-graph-selection` state and the 32-entry write queue (`MAX_WRITE_QUEUE = 32`) are cleared on Agent disposal or plugin unload; unconsumed write bursts above 32 drop the oldest notification while incrementing the dropped counter.
- **UI canvas and desktop verification stay separate** — React Flow rendering, node interaction, and window-level co-editing acceptance belong to `@deepseek-ai/dsh-client-ui-avenlo-graph` and desktop integration checks.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
