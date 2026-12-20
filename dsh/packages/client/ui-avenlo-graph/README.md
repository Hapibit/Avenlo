---
description: "Avenlo right-side React Flow graph workbench for co-editing .graph.json diagrams, syncing Session selections, collapsing inspectors, and resolving workspace edits."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-graph

English | [中文](README.zh.md)

## Summary

Edit, inspect, and co-author structured diagrams alongside any Session in the right sidebar or the main workbench panel. Users can drag React Flow nodes, frames, and material cards, apply 14 layered and UML starter templates, collapse the node inspector per viewport width, open or save `.graph.json` files, and ask the Session's model about selected items. Each Session keeps its own undo/redo history, local draft persistence, and three-way merge with AI disk writes. Canvas edits persist locally until saved, and a capped summary of the current graph binding and selection enters model context.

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

Mount this plugin in the Web composition alongside `@deepseek-ai/dsh-avenlo-graph` to open an interactive diagram beside any Session.

### When to choose it

Choose this workbench when a user or agent needs to build, inspect, and co-edit layered knowledge, architecture, exploration, practice, project, and dialogue maps or classic flow, state, class, ER, use-case, component, deployment, and sequence diagrams. Use [Document Preview](../ui-sidebar-documentpreview/README.md) for standalone local files, and use `@deepseek-ai/dsh-client-ui-avenlo-explain` for inline interactive explanation cards inside chat messages.

### Minimal configuration

The package accepts no plugin configuration fields; the shipped Web composition enables it in the `dsh.client` plugin list alongside the Host graph service.

```yaml
- id: ui-avenlo-graph
  name: '@deepseek-ai/dsh-client-ui-avenlo-graph'
```

See the generated [configuration catalog](../../../docs/config-catalog.md) for the service inventory. When `@deepseek-ai/dsh-avenlo-graph` is absent on the Host, local editing, browser file open/save, clipboard import, and export still work without live selection projection or workspace write watching.

### Editing, inspector, and persistence

Open the workbench from the Session header utility button, the composer left-bar launcher, or the left-sidebar Graph panel. Double-click the canvas to add nodes, drag from ports to connect edges, drop files or paste URLs and notes as material cards (readable and editable in `GraphReader`), and collapse or expand region frames without losing member ownership. `GraphToolbar` provides the floating canvas header with graph switching, hierarchy breadcrumbs, subgraph creation/navigation, shape/template/layout/search/save/export/send/more menus (including **Save and bind to workspace** and **Save As**), rename modal, and conflict recovery bars, while `?` opens `GraphShortcutsModal` for the keyboard shortcuts cheatsheet.

Node search reports no results only for a nonblank query. The toolbar search button, the search box close button, and `Esc` all clear the query, remove search highlighting, and return focus to the toolbar search button.

Selecting a non-frame node opens the node inspector (`label`, `description`, `certainty`, `sources`, and shape-specific fields such as `attributes`, `methods`, `SequenceEditor` for IME-safe sequence `participants` chips and solid/dashed `messages` cards with single-step undo coalescing, or interactive math plots rendered by `GraphMathView` with 2D SVG curves/distributions, numerical derivatives/integrals, and rotatable 3D surfaces). The inspector collapses and remembers separate preferences in `localStorage` for wide (`> 540 px`) and narrow (`<= 540 px`) workbenches.

Edits debounce (`350 ms`) per Session into `localStorage` (`avenlo.graph.v1:<sessionId>` and `:meta`), preserving up to `50` in-memory undo/redo steps and up to `12` compact undo snapshots across page reloads (`Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z`, `Ctrl/Cmd+Y`). When a bound local file handle (`2000 ms` polling) or Host `watchWrites` reports a new `.graph.json` revision, node- and edge-level three-way merge auto-merges non-conflicting updates with one undo step or raises an inline banner to load the external version or keep local edits.

The toolbar lists workspace graph files and previously opened drafts. Workspace-bound graphs keep their own local draft, undo history, and viewport per Session and workspace. Opening a linked subgraph adds its parent to the breadcrumb, which restores the parent and the node that opened the link. An update to a known background file reconciles against that draft the next time the file opens.

Dragging or pasting a PDF, DOC, or DOCX stores its original bytes in the native Host attachment store when the graph Remote is available. The material reader downloads the original file from the graph's workspace. Browser drafts and saved graphs hold only the attachment reference. An upload that finishes while another workspace-bound graph is visible goes to the originating graph's draft.

The same-Session AI edit action binds its Composer draft to the current graph and on-disk revision. The model's graph tools validate that target from the submitted user message even if the visible file changes. An invalid or stale ticket asks the user to start a new edit from the original graph.

Opened root Sessions watch Host graph writes even with the graph tab closed. A new valid AI write updates that Session's canvas and opens the right graph tab if the Session is on screen. A dirty canvas without a binding to the incoming workspace file keeps its edits and shows the incoming file as an external candidate. Updates to background Sessions do not move the foreground tab.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Design concept

`src/index.ts` exports an empty Node `apply()` hook because the workbench runs solely in the browser. `src/client/index.ts` mounts `@deepseek-ai/dsh-avenlo-graph/remote` onto `ctx.remote`, injects `remote.avenloGraph`, and registers the `avenlo-graph` right-sidebar tab (`GraphTab`), main panel (`GraphPanel`), left-sidebar icon (`GraphIcon`), Session header and composer launchers (`GraphButton`), and composer selection indicator (`GraphSelectionChip`).

Both `GraphTab` and `GraphPanel` subscribe to one shared per-Session `GraphSessionStore` (`src/client/session-store.ts`) via `useSyncExternalStore`. `selection-state.ts` serializes the active graph metadata and selected nodes/edges within bounded byte limits, and `GraphSessionStore` owns publication and bounded reconnection independently of mounted graph surfaces.

`write-supervisor.ts` retains Host write and selection subscriptions for opened root Sessions. A Session starting a run can resume both subscriptions during bounded reconnect backoff. The supervisor releases them when tracking ends or the plugin unloads. A write event advances the replay cursor only when it matches an already observed revision or its read verifies the canvas generation, workspace identity, path and SHA-256.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Empty Host/Node entrypoint for the browser-only plugin |
| [`src/client/index.ts`](src/client/index.ts) | Client plugin entry: mounts `avenloGraph` remote and registers slots and locale dictionaries |
| [`src/client/GraphTab.tsx`](src/client/GraphTab.tsx) | React Flow canvas, collapsible inspector, keyboard shortcuts, and ask/send orchestration |
| [`src/client/GraphToolbar.tsx`](src/client/GraphToolbar.tsx) | Floating top canvas toolbar, hierarchy breadcrumbs, switcher/overflow menus, rename modal, and version recovery bars |
| [`src/client/GraphTabOverlays.tsx`](src/client/GraphTabOverlays.tsx) | Floating overlays host composing `GraphSendMenuHost`, `GraphWorkspaceLeadOverlays`, search, menus, and canvas chrome |
| [`src/client/GraphShortcutsModal.tsx`](src/client/GraphShortcutsModal.tsx) | Accessible `?`-toggled keyboard shortcuts cheatsheet modal |
| [`src/client/GraphMathView.tsx`](src/client/GraphMathView.tsx) | Interactive math plot node view with 2D SVG functions/distributions, calculus overlays, and rotatable 3D surface canvas |
| [`src/client/SequenceEditor.tsx`](src/client/SequenceEditor.tsx) | Structured inspector editor for sequence diagram participant chips and solid/dashed message cards |
| [`src/client/GraphPanel.tsx`](src/client/GraphPanel.tsx) | Main-column wrapper following the active Session |
| [`src/client/GraphSelectionChip.tsx`](src/client/GraphSelectionChip.tsx) | Composer left-bar indicator displaying synced selection counts with one-click clear |
| [`src/client/session-store.ts`](src/client/session-store.ts) | Shared per-Session external store, debounced `localStorage` persistence, undo/redo, and Host sync |
| [`src/client/selection-state.ts`](src/client/selection-state.ts) | Selection snapshot builder capped at `100` items and `10_000` serialized bytes |
| [`src/client/merge.ts`](src/client/merge.ts) | Node- and edge-level three-way merge and conflict classification |
| [`src/client/frames.ts`](src/client/frames.ts) | Frame containment and collapsed-region projection helpers |
| [`src/client/GraphReader.tsx`](src/client/GraphReader.tsx) | Docked/overlay reader and note editor for material nodes |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages to follow the sidebar lifecycle, slot contracts, and Host persistence boundary around the graph workbench.

- [Right Sidebar](../../../docs/subsystems/sidebar-right.md) — tab registration, focus, and right-pane lifecycle.
- [Slots](../../../docs/subsystems/slots.md) — slot declaration, runtime seats, and `inject` wiring.
- [Host graph plugin](../../avenlo/graph/src/index.ts) — `avenlo_graph_read` / `avenlo_graph_write` tools, `avenlo-graph-selection` domain, and file locks.
- [Client package map](../README.md) — adjacent browser UI packages and conventions.
- [Third-party notices](THIRD_PARTY_NOTICES.md) — ThoughtDAG MIT attribution and bundled `@xyflow/react` notice.

-----

<a id="model-experience"></a>
## Model Experience

### Synchronized graph selection

#### What the model sees

When `@deepseek-ai/dsh-avenlo-graph` is mounted, the Session store publishes `GraphSelectionState` through `remote.avenloGraph.update` into the root Session's `avenlo-graph-selection` `pluginState` domain, carrying graph metadata, a safe relative path for a workspace-bound file, total counts, and selected node/edge IDs, labels, truncated descriptions, and certainty tags. Closing the last graph surface retains the binding. Clear on `GraphSelectionChip` updates only the selection to empty. Bound files include an opaque workspace identity, which isolates another workspace using the same relative path.

#### Token effect

Conditional bounded injection: zero tokens when the Host remote is absent or the Session has no graph binding or active draft, and up to the client's `10_000`-byte serialization budget (inside the Host domain's 12 KiB cap) in `<current_plugin_state>` while active.

#### KV Cache effect

Selection updates mutate only the dynamic `runtime-context` tail via the Host `pluginState` domain and never alter the `system/message` prefix or append Session history events.

### User-initiated ask and send actions

#### What the model sees

The workbench issues no background model requests. **Ask about selection** appends a draft naming the selected items, with immediate queueing available when the conversation service is absent. **Ask AI to edit the current graph in place** appends instructions to the owning Session's Composer for the user to complete and submit. The prompt includes the exact bound path, the graph JSON and selection summary, and the read-before-write instructions using `expected_hash`. Other **Send to chat** actions queue the graph JSON and selection summary for the selected Session.

#### Token effect

Zero automatic tokens; user-triggered sends carry only the drafted selection question or the serialized graph JSON plus header sent to the chosen target Session.

#### KV Cache effect

Staging a composer draft leaves Session history untouched until user submission; confirmed sends append a regular user message at the target Session's history tail without invalidating earlier prefix tokens.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define current boundaries of the client graph workbench.

- **Unwritten canvas edits stay local to the browser origin** — debounced `localStorage` drafts (`avenlo.graph.v1:<sessionId>`) survive reloads in the same browser profile, whereas workspace `.graph.json` persistence requires Save, Host `writeGraph`, or File System Access handles.
- **Selection projection is capped and Session-scoped** — `buildSelectionState` truncates selections beyond `100` items or `10_000` bytes and retains Host graph binding when the last graph surface closes. Selection streams retry with a finite budget and resume on connection reset or a new Session run.
- **Concurrent semantic conflicts require manual resolution** — simultaneous edits to the same node, edge, or graph metadata pause auto-merge and display an inline banner to load the external version or keep local edits.
- **Unit and jsdom coverage is distinct from real-window acceptance** — component and store specs do not replace real-browser verification of React Flow drag, zoom, IME composition, and desktop/web layout resizing.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
