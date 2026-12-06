---
description: "Avenlo graph file Host plugin providing workspace-confined .graph.json read/write tools, atomic write notifications, and root-Session selection projection."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-graph

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-avenlo-graph` equips live Agents with workspace-confined `.graph.json` read and write tools (`avenlo_graph_read`, `avenlo_graph_write`) and maintains a per-root-Session `avenlo-graph-selection` state projection plus write-notification queue for the right-hand graph canvas. Optimistic concurrency uses file SHA-256 `expected_hash` checks inside a cross-process file lock before atomic replacement. Subagents share the owning root Session's write notifications without opening separate selection domains. The package exposes the owner-only `avenloGraph` Remote for browser graph co-editing and stores no separate server graph database.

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

Every live Agent receives `avenlo_graph_read` (`planAccess: 'read'`) and `avenlo_graph_write`. Both tools use the Session's effective working directory after the user opens a workspace or selects a directory. They verify canonical containment via `realpath` and `lstat`, enforce a 2 MiB ceiling, and accept `.graph.json` or `.json` files validated by `parseGraphJson`.

The editable-graph prompt guide appears when the model is offered `avenlo_graph_write`. The guide and tool descriptions direct explicit new-graph requests to `.avenlo/graphs/<name>.graph.json`. Requests to edit the current graph target the current Session's projected `graph.filePath`; selection controls the edit scope, and an empty selection keeps the same file target. Read the latest content and hash before editing, preserve unrelated nodes, edges, coordinates, and user changes, and resolve unsaved edits or a missing binding before writing. For tool writes, each omitted coordinate uses a fixed grid position based on node order. Explicit finite coordinates and other graph fields are preserved. Graph files on disk and writes from the owner UI still require both coordinates.

### Concurrency, selection, and Remote API

`avenlo_graph_write` requires the exact `expected_hash` returned by `avenlo_graph_read` whenever the target already exists. Omit it to create a new file. Under `withFileLock`, the writer checks existence or compares the on-disk SHA-256 before `writeFileAtomic`. After a conflict, read the current file and merge the changes before attempting another write. Successful tool writes queue a `{ filePath, sha256, updatedAt }` event on the owning root Session when both Sessions share a working directory (up to 32 entries).

The Host attaches the `avenlo-graph-selection` `pluginState` domain (12 KiB ceiling) exclusively to live root Agents (`ctx.agents.roots()`). The authenticated owner UI consumes `GraphUiRemote` (`ctx.avenloGraphUi`, namespace `avenloGraph`) via `update`, `clear`, `current`, `watch`, `watchWrites`, `readGraph`, and `writeGraph`; every Remote call verifies both `principal.kind === 'owner'` and a live root `sessionId`.

`storeAttachment` and `readAttachment` use the native attachment provider for original bytes up to 8 MiB. The provider's file alias is scoped to the canonical graph workspace. Reads verify the current workspace and the native provider checks the original digest and length. Attachment references are local to the Host that stored their content.

`prepareEdit` issues a short-lived ticket for a graph path, workspace and on-disk hash. The graph tools resolve the ticket from actual user input in the open root Session turn and enforce the prepared file and hash for that turn. Tickets expire when their Host Session is replaced. A prepared edit can write only its original revision and must be prepared again if the file changes.

Deselect with `update`, sending an empty selection while retaining the graph binding. `clear` removes the entire graph and selection projection. The bound `graph.workspaceId` is the canonical working directory's 64-digit hexadecimal SHA-256, normalized to lowercase and projected only with a valid `graph.filePath`. When a tool target matches that path, both reads and writes require a verified workspace identity. Rebind the graph to a file in the current workspace to resume editing an older or mismatched binding. Other graph paths still resolve within the current working directory. A `complete: true` persona removes the plugin's appended system section after assembly. Tool descriptions and the required `plugin-state` context remain available to the model.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section summarizes the runtime ownership and validation architecture; the complete contract is covered in [Use this package](#use-this-package).

### Design concept

[`apply`](src/index.ts) registers `GraphUiRemote` on the plugin fiber, attaches `avenlo-graph-selection` domains only for live root Agents, and installs `avenlo_graph_read` and `avenlo_graph_write` on every live Agent. For a delegated write, `resolveRootSessionId` walks runtime ownership first, then follows a subagent header's parent Session to another live Agent when its runtime creator is unavailable. `GraphSelectionRegistry` holds the domain, selection revisions, and write queue for each root Session. Agent disposal or plugin unload clears the domain and queue.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry (`avenlo-graph`): root-Session resolution, domain attach/detach, and tool registration |
| [`src/tools.ts`](src/tools.ts) | `avenlo_graph_read`, `avenlo_graph_write`, canonical `realpath` boundary checks, and locked atomic writes |
| [`src/graph-file.ts`](src/graph-file.ts) | Pure `parseGraphJson` schema validation (`format`, `version`, `graphType`, nodes, edges, `sources`, `certainty`) |
| [`src/selection.ts`](src/selection.ts) | `GraphSelectionRegistry`, normalization, 12 KiB `pluginState` domain, and 32-entry write-event streams |
| [`src/selection-types.ts`](src/selection-types.ts) | Shared pure JSON selection, graph-type, shape, edge-kind, and write-event type declarations |
| [`src/remote.ts`](src/remote.ts) | Owner-only `GraphUiRemote` (`avenloGraph`) for selection sync, write streams, and workspace graph I/O |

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

`avenlo_graph_read` returns full validated JSON text up to 2 MiB and its SHA-256 `hash`. `avenlo_graph_write` returns the node and edge counts and the relative file path in a single line.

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
