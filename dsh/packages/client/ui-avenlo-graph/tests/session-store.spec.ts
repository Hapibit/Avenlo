// @vitest-environment jsdom
import type { GraphSelectionState, GraphFileWriteEvent, GraphWorkspaceFilePayload } from '@deepseek-ai/dsh-avenlo-graph/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fromGraph, linkedWorkspaceGraph, toNodes, type AnyGraphNode, type GraphFile } from '../src/client/graph.ts'
import type { GraphSelectionRemote } from '../src/client/selection-remote.ts'
import {
  getGraphSessionStore, GraphSessionStore, GRAPH_PERSIST_DEBOUNCE_MS, GRAPH_STORAGE_PREFIX,
  MAX_CACHED_SESSION_STORES, MAX_PERSISTED_HISTORY, resetGraphSessionStores,
} from '../src/client/session-store.ts'

function relabel(node: AnyGraphNode, label: string): AnyGraphNode {
  return Object.assign({}, node, { data: { ...node.data, label } })
}

const workspaceId = 'a'.repeat(64)

function graphRemoteFixture(overrides: Partial<GraphSelectionRemote>): GraphSelectionRemote {
  const unexpected = (): never => { throw new Error('Unexpected Graph Remote call from this fixture') }
  return {
    clear: unexpected,
    current: unexpected,
    readGraph: unexpected,
    update: unexpected,
    watch: unexpected,
    watchWrites: unexpected,
    writeGraph: unexpected,
    ...overrides,
  }
}

describe('GraphSessionStore debounced persistence, reopen recovery, and 3-way merge', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetGraphSessionStores()
    localStorage.clear()
  })

  afterEach(() => {
    resetGraphSessionStores()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('recovers an independent draft and undo history when returning to another workspace graph after reopen', async () => {
    const pathA = 'a.graph.json', pathB = 'b.graph.json'
    const file = (filePath: string, label: string): GraphWorkspaceFilePayload => ({
      filePath, workspaceId, sha256: label.repeat(64).toLowerCase(),
      text: JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [{ id: 'n', label, x: 0, y: 0 }], edges: [] }),
    })
    const remote = graphRemoteFixture({ readGraph: async (_sessionId, path) => ({ ok: true, value: file(path, path === pathA ? 'A' : 'B') }) })
    let store = getGraphSessionStore('multiple-workspace-files', 'untitled')
    await store.openLinkedWorkspaceGraph(pathA, remote, new AbortController().signal)
    store.rememberWorkspaceViewport({ x: 25, y: 15, zoom: 1.4 })
    store.pushHistory()
    store.setNodes(nodes => nodes.map(node => relabel(node, 'A draft')), { markDirty: true })
    await store.openLinkedWorkspaceGraph(pathB, remote, new AbortController().signal)
    expect(store.getState().nodes[0]?.data.label).toBe('B')
    expect(store.getState().dirty).toBe(false)
    expect(store.workspaceViewport()).toBeUndefined()
    store.flush(true)
    resetGraphSessionStores()
    store = getGraphSessionStore('multiple-workspace-files', 'untitled')
    await store.openLinkedWorkspaceGraph(pathA, remote, new AbortController().signal)
    expect(store.getState().workspaceFilePath).toBe(pathA)
    expect(store.getState().nodes[0]?.data.label).toBe('A draft')
    expect(store.getState().dirty).toBe(true)
    expect(store.workspaceViewport()).toEqual({ x: 25, y: 15, zoom: 1.4 })
    store.undo()
    expect(store.getState().nodes[0]?.data.label).toBe('A')
  })

  it('retains the file identity of a material upload completed while another graph is visible', async () => {
    const pathA = '.avenlo/graphs/alpha.graph.json', pathB = '.avenlo/graphs/beta.graph.json'
    const remote = graphRemoteFixture({ readGraph: async (_sessionId, path) => ({ ok: true, value: {
      filePath: path, workspaceId, sha256: `sha:${path}`, text: JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [], edges: [] }),
    } }) })
    const store = getGraphSessionStore('upload-file-origin', 'untitled')
    const signal = new AbortController().signal
    await store.openLinkedWorkspaceGraph(pathA, remote, signal)
    const origin = store.getState()
    await store.openLinkedWorkspaceGraph(pathB, remote, signal)
    expect(store.addMaterial({ id: 'asset', position: { x: 0, y: 0 }, type: 'material', data: { label: 'Report', material: 'file', fileName: 'report.docx' } }, origin)).toBe(true)
    expect(store.getState().workspaceFilePath).toBe(pathB)
    expect(store.getState().nodes).toHaveLength(0)
    await store.openLinkedWorkspaceGraph(pathA, remote, signal)
    expect(store.getState().nodes[0]?.id).toBe('asset')
  })

  it('leaves graph B visible when an AI write lands on A and shows that revision on return', async () => {
    const pathA = 'a.graph.json', pathB = 'b.graph.json'
    const store = getGraphSessionStore('background-file-write', 'untitled')
    let labelA = 'A'
    const text = (label: string): string => JSON.stringify({ format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'node', label, x: 0, y: 0 }], edges: [] })
    const remote = graphRemoteFixture({
      readGraph: async (_sessionId, path) => {
        const label = path === pathA ? labelA : 'B'
        return { ok: true, value: { filePath: path, workspaceId, sha256: label, text: text(label) } }
      },
      update: async () => ({ ok: true, value: undefined }),
      watch: (_sessionId, signal) => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() {
        yield null
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => { resolve() }, { once: true }))
      } }),
      watchWrites: (_sessionId, signal) => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() {
        yield { filePath: pathA, workspaceId, sha256: labelA, updatedAt: Date.now(), streamId: 'graph', sequence: 1 }
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => { resolve() }, { once: true }))
      } }),
    })
    const signal = new AbortController().signal
    await store.openLinkedWorkspaceGraph(pathA, remote, signal)
    await store.openLinkedWorkspaceGraph(pathB, remote, signal)
    labelA = 'A updated'
    const release = store.attachWriteWatch(remote)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(store.getState().workspaceFilePath).toBe(pathB)
      expect(store.getState().nodes[0]?.data.label).toBe('B')
      await store.openLinkedWorkspaceGraph(pathA, remote, signal)
      expect(store.getState().nodes[0]?.data.label).toBe('A updated')
    } finally {
      release()
    }
  })

  it.each([false, true])('retains an unconfirmed local selection (%s) when a failed update reconnects to an old Host frame', async (selected) => {
    const store = getGraphSessionStore('selection-offline', 'untitled')
    store.loadSynchronizedText(JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }], edges: [] }), 'same.graph.json', {
      workspaceFilePath: 'same.graph.json', workspaceId,
    })
    const old: GraphSelectionState = {
      graph: { name: 'same.graph.json', filePath: 'same.graph.json', workspaceId, dirty: false, savedToFile: true, nodeCount: 1, edgeCount: 0 },
      selection: { nodes: selected ? [] : [{ id: 'a', label: 'A' }], edges: [], nodeCount: selected ? 0 : 1, edgeCount: 0, truncated: false },
    }
    let offline = false
    const publications: GraphSelectionState[] = []
    const remote = graphRemoteFixture({
      update: async (_sid, state) => {
        publications.push(state)
        if (offline) throw new Error('transport lost')
        return { ok: true, value: undefined }
      },
      watch: (_sid, signal) => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() {
        yield old
        await new Promise<void>((resolve) => { signal?.addEventListener('abort', () => { resolve() }, { once: true }) })
      } }),
    })
    const release = store.attachWriteWatch(remote)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getState().nodes[0]?.selected === true).toBe(!selected)
    offline = true
    store.setNodes(nodes => nodes.map(node => ({ ...node, selected })), { persist: false })
    await vi.advanceTimersByTimeAsync(0)
    offline = false
    publications.length = 0
    store.resumeWriteWatch(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getState().nodes[0]?.selected).toBe(selected)
    expect(publications.at(-1)?.selection.nodeCount).toBe(selected ? 1 : 0)
    // After confirmation, a new Host snapshot is authoritative when there are no new local edits.
    store.resumeWriteWatch(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getState().nodes[0]?.selected).toBe(!selected)
    release()
  })

  it('does not apply a delayed publication echo over a newer local selection', async () => {
    const store = getGraphSessionStore('selection-echo', 'untitled')
    store.loadSynchronizedText(JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }], edges: [] }), 'same.graph.json', {
      workspaceFilePath: 'same.graph.json', workspaceId,
    })
    const publications: GraphSelectionState[] = []
    let echo: ((state: GraphSelectionState) => void) | undefined
    const remote = graphRemoteFixture({
      update: async (_sid, state) => { publications.push(state); return { ok: true, value: undefined } },
      watch: () => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() {
        yield null
        yield await new Promise<GraphSelectionState>((resolve) => { echo = resolve })
      } }),
    })
    const release = store.attachWriteWatch(remote)
    await vi.advanceTimersByTimeAsync(0)
    store.setNodes(nodes => nodes.map(node => ({ ...node, selected: true })), { persist: false })
    const earlier = publications[0]
    expect(earlier).toBeDefined()
    if (earlier !== undefined) echo?.(earlier)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getState().nodes[0]?.selected).toBe(true)
    expect(publications).toHaveLength(2)
    release()
  })

  it('ignores another workspace selection on the same path without echoing its state', async () => {
    const store = getGraphSessionStore('workspace-selection', 'untitled')
    store.loadSynchronizedText(JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }], edges: [] }), 'same.graph.json', {
      workspaceFilePath: 'same.graph.json', workspaceId,
    })
    store.setNodes(nodes => nodes.map(node => ({ ...node, selected: true })), { persist: false })
    const update = vi.fn(async (_sid: string, _state: GraphSelectionState) => ({ ok: true as const, value: undefined }))
    const remote = graphRemoteFixture({ update,
      watch: () => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() {
        yield { graph: { name: 'same.graph.json', filePath: 'same.graph.json', workspaceId: 'b'.repeat(64), dirty: false, savedToFile: true, nodeCount: 1, edgeCount: 0 },
          selection: { nodes: [], edges: [], nodeCount: 0, edgeCount: 0, truncated: false } }
      } }),
    })
    const release = store.attachWriteWatch(remote)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getState().nodes[0]?.selected).toBe(true)
    expect(update.mock.calls[0]?.[1].graph.workspaceId).toBe(workspaceId)
    release()
  })

  it.each([false, true])('clears remote selection for a normalized graph name and publishes fresh canvas counts (bound=%s)', async (bound) => {
    const store = getGraphSessionStore('normalized-selection', 'untitled')
    const fileName = `  My   ${'graph'.repeat(40)}.graph.json `
    const normalizedName = `My ${'graph'.repeat(40)}`.slice(0, 179) + '…'
    const binding = bound ? { filePath: 'bound.graph.json', workspaceId } : {}
    store.loadSynchronizedText(JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }], edges: [] }), fileName,
      bound ? { workspaceFilePath: binding.filePath, workspaceId } : undefined)
    const initial: GraphSelectionState = {
      graph: { name: bound ? 'Alias for same file' : normalizedName, ...binding, dirty: false, savedToFile: bound, nodeCount: 1, edgeCount: 0 },
      selection: { nodes: [{ id: 'a', label: 'A' }], edges: [], nodeCount: 1, edgeCount: 0, truncated: false },
    }
    const cleared = Promise.withResolvers<GraphSelectionState>()
    const publications: GraphSelectionState[] = []
    const remote = graphRemoteFixture({
      update: async (_sid, state) => { publications.push(state); return { ok: true, value: undefined } },
      watch: () => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() {
        yield initial
        yield await cleared.promise
      } }),
    })
    const release = store.attachSurface(remote)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(store.getState().nodes[0]?.selected).toBe(true)
      store.setNodes(nodes => [...nodes, { id: 'b', type: 'graph', position: { x: 0, y: 0 }, data: { label: 'B' } }], { markDirty: true })
      await vi.advanceTimersByTimeAsync(0)
      cleared.resolve({ ...initial, selection: { nodes: [], edges: [], nodeCount: 0, edgeCount: 0, truncated: false } })
      await vi.advanceTimersByTimeAsync(0)
      expect(store.getState().nodes[0]?.selected).toBe(false)
      expect(publications.at(-1)).toMatchObject({
        graph: { name: normalizedName, dirty: true, nodeCount: 2, ...binding },
        selection: { nodeCount: 0 },
      })
    } finally { release() }
  })

  it('refuses an existing workspace target without retrying it as an overwrite', async () => {
    const store = getGraphSessionStore('workspace-collision', 'untitled')
    const writeGraph = vi.fn(async () => { throw new Error('目标文件已存在') })
    const remote = graphRemoteFixture({ writeGraph })
    expect(await store.saveToWorkspace({ remote, filePath: '.avenlo/graphs/existing.graph.json' })).toEqual({ status: 'conflict' })
    expect(writeGraph).toHaveBeenCalledTimes(1)
    expect(store.getState().workspaceFilePath).toBeUndefined()
    expect(store.getState().status?.key).toBe('workspaceTargetExists')
  })

  it.each(['keep', 'accept', 'merge'] as const)('retains the local copy as the save target after resolving a Save As conflict with %s', (resolution) => {
    const store = getGraphSessionStore('local-save-conflict', 'untitled')
    const filePath = 'workspace.graph.json'
    const document = (label: string) => JSON.stringify({ format: 'avenlo-graph', version: 1, name: filePath,
      nodes: [{ id: 'a', label, x: 0, y: 0 }], edges: [] })
    store.loadSynchronizedText(document('Base'), filePath, { workspaceFilePath: filePath, workspaceId, sha256: 'a'.repeat(64) })
    store.setNodes(nodes => nodes.map(node => relabel(node, 'Local edit')), { markDirty: true })
    const target = document('Existing local file')
    const handle = { name: 'local.graph.json', getFile: vi.fn(), createWritable: vi.fn() }
    expect(store.receiveExternalGraph(target, { fileName: handle.name, fileHandle: handle })).toBe('conflict')
    expect(store.getState().workspaceFilePath).toBe(filePath)
    if (resolution === 'keep') store.keepLocalOverExternal()
    if (resolution === 'accept') store.acceptExternalVersion()
    if (resolution === 'merge') store.acceptNonConflictingChanges()
    expect(store.getState().externalText).toBeUndefined()
    expect(store.getState().fileHandle).toBe(handle)
    expect(store.getState().workspaceFilePath).toBeUndefined()
    expect(store.getState().workspaceId).toBeUndefined()
    expect(store.getState().lastWriteSha256).toBeUndefined()
    expect(store.getState().nodes[0]?.data.label).toBe(resolution === 'accept' ? 'Existing local file' : 'Local edit')
    if (resolution !== 'keep') {
      store.undo()
      expect(store.getState().workspaceFilePath).toBe(filePath)
      store.redo()
      expect(store.getState().workspaceFilePath).toBeUndefined()
      expect(store.getState().fileHandle).toBe(handle)
    }
  })

  it('publishes the bound graph without a surface and republishes after transport reset', async () => {
    const store = getGraphSessionStore('binding-lifetime', 'untitled')
    store.loadSynchronizedText(JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [], edges: [] }), 'bound.graph.json', {
      workspaceFilePath: 'bound.graph.json', workspaceId,
    })
    const states: Array<{ sessionId: string; filePath: string | undefined }> = []
    const remote = graphRemoteFixture({
      update: async (sessionId, state) => {
        states.push({ sessionId, filePath: state.graph.filePath })
        return { ok: true, value: undefined }
      },
      watch: () => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() { yield null } }),
    })
    const release = store.attachWriteWatch(remote)
    await vi.advanceTimersByTimeAsync(0)
    expect(states).toContainEqual({ sessionId: 'binding-lifetime', filePath: 'bound.graph.json' })
    states.length = 0
    await vi.advanceTimersByTimeAsync(250)
    expect(states).toContainEqual({ sessionId: 'binding-lifetime', filePath: 'bound.graph.json' })
    states.length = 0
    store.resumeWriteWatch(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(states).toContainEqual({ sessionId: 'binding-lifetime', filePath: 'bound.graph.json' })
    release()
  })

  it('reconnects selection with a finite budget and an explicit resume entry', async () => {
    const store = getGraphSessionStore('selection-retry', 'untitled')
    let attempts = 0
    const remote = graphRemoteFixture({
      watch: () => ({
        send() {},
        end() {},
        dispose() {},
        async *[Symbol.asyncIterator]() {
          attempts++
          if (attempts < 0) yield* []
          throw new Error('offline')
        },
      }),
    })
    const release = store.attachWriteWatch(remote)
    await vi.advanceTimersByTimeAsync(10000)
    expect(attempts).toBe(5)
    await vi.advanceTimersByTimeAsync(10000)
    expect(attempts).toBe(5)
    store.resumeWriteWatch()
    await vi.advanceTimersByTimeAsync(0)
    expect(attempts).toBe(6)
    release()
  })

  it('reopens the newer manual binding without re-adopting an already consumed older Host write', async () => {
    const oldPath = 'earlier.graph.json', newPath = 'manual.graph.json'
    const document = (name: string) => JSON.stringify({ format: 'avenlo-graph', version: 1, name, nodes: [], edges: [] })
    const event = { filePath: oldPath, sha256: 'a'.repeat(64), workspaceId, updatedAt: 1, streamId: 'test-history', sequence: 1 }
    let next: GraphFileWriteEvent = event
    const first = new GraphSessionStore('manual-after-replay', 'untitled')
    const remote = graphRemoteFixture({
      watchWrites: () => ({
        send: () => {}, end: () => {}, dispose: () => {},
        async *[Symbol.asyncIterator]() { yield next },
      }),
      readGraph: async () => ({ ok: true, value: { ...next, text: document(next.filePath) } }),
    })
    const releaseFirst = first.attachWriteWatch(remote)
    await vi.advanceTimersByTimeAsync(0)
    expect(first.getState().workspaceFilePath).toBe(oldPath)
    first.loadSynchronizedText(document(newPath), newPath, { workspaceFilePath: newPath, workspaceId })
    releaseFirst()
    const reopened = new GraphSessionStore(first.sessionId, 'untitled')
    const releaseReopened = reopened.attachWriteWatch(remote)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(reopened.getState().workspaceFilePath).toBe(newPath)
      expect(reopened.fitRevision).toBe(0)
      next = { ...event, filePath: 'during-reconnect.graph.json', sequence: 2, updatedAt: 2 }
      reopened.resumeWriteWatch(true)
      await vi.advanceTimersByTimeAsync(0)
      // Background writes without openInCanvas never hijack an already bound canvas:
      expect(reopened.getState().workspaceFilePath).toBe(newPath)
      expect(reopened.workspaceGraphPaths()).toContain('during-reconnect.graph.json')
      next = {
        ...event,
        filePath: 'new-host-generation.graph.json',
        streamId: 'replacement-host',
        sequence: 1,
        updatedAt: 3,
        openInCanvas: true,
      }
      reopened.resumeWriteWatch(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(reopened.getState().workspaceFilePath).toBe(next.filePath)
    } finally { releaseReopened() }
  })

  it.each(['generation', 'path', 'hash', 'identity'] as const)('accepts a re-delivered Host write after rejecting a read with mismatched %s', async (mismatch) => {
    const filePath = 'current.graph.json'
    const sha256 = 'b'.repeat(64)
    const document = (label: string) => JSON.stringify({ format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label, x: 0, y: 0 }], edges: [] })
    const store = new GraphSessionStore('host-replay-mismatch', 'untitled')
    store.loadSynchronizedText(document('Before'), filePath, { workspaceFilePath: filePath, workspaceId })
    const event = { filePath, sha256, workspaceId, updatedAt: 1, streamId: 'host-stream', sequence: 1 }
    const updated = { filePath, sha256, workspaceId, text: document('Host edit') }
    const firstRead = Promise.withResolvers<Awaited<ReturnType<GraphSelectionRemote['readGraph']>>>()
    const readGraph = vi.fn<GraphSelectionRemote['readGraph']>().mockReturnValueOnce(firstRead.promise)
      .mockResolvedValue({ ok: true, value: updated })
    const remote = graphRemoteFixture({
      watchWrites: () => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() { yield event } }),
      readGraph,
    })
    const release = store.attachWriteWatch(remote)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(readGraph).toHaveBeenCalledTimes(1)
      if (mismatch === 'generation') {
        store.loadSynchronizedText(document('Before'), filePath, { workspaceFilePath: filePath, workspaceId })
      }
      firstRead.resolve({ ok: true, value: { ...updated,
        ...(mismatch === 'path' ? { filePath: 'other.graph.json' } : {}),
        ...(mismatch === 'hash' ? { sha256: 'c'.repeat(64) } : {}),
        ...(mismatch === 'identity' ? { workspaceId: 'd'.repeat(64) } : {}),
      } })
      await vi.advanceTimersByTimeAsync(0)
      expect(store.getState().nodes[0]?.data.label).toBe('Before')
      await vi.advanceTimersByTimeAsync(250)
      expect(store.getState().nodes[0]?.data.label).toBe('Host edit')
    } finally { release() }
  })

  it('restores both graph baselines on reopen and repeated A to B to A undo', () => {
    const store = new GraphSessionStore('reopen-same-binding', 'untitled')
    const a = 'a.graph.json', b = 'b.graph.json'
    const document = (name: string, label: string) => JSON.stringify({ format: 'avenlo-graph', version: 1, name,
      nodes: [{ id: 'a', label, x: 0, y: 0 }], edges: [] })
    store.loadSynchronizedText(document(a, 'Base A'), a, { workspaceFilePath: a, workspaceId })
    store.pushHistory()
    store.setNodes(nodes => nodes.map(node => relabel(node, 'Local A')), { markDirty: true })
    store.loadSynchronizedText(document(b, 'Base B'), b, { workspaceFilePath: b, workspaceId, preserveHistory: true })
    store.loadSynchronizedText(document(a, 'Base A'), a, { workspaceFilePath: a, workspaceId, preserveHistory: true })
    store.flush(true)

    const reopened = new GraphSessionStore(store.sessionId, 'untitled')
    try {
      reopened.undo()
      expect(reopened.getState()).toMatchObject({ workspaceFilePath: b, dirty: false, baseGraph: { nodes: [{ label: 'Base B' }] } })
      reopened.undo()
      expect(reopened.getState()).toMatchObject({ workspaceFilePath: a, dirty: true, baseGraph: { nodes: [{ label: 'Base A' }] } })
      expect(reopened.getState().nodes[0]?.data.label).toBe('Local A')
      reopened.undo()
      expect(reopened.getState()).toMatchObject({ workspaceFilePath: a, dirty: false })
    } finally { reopened.flush(true) }
  })

  it('retains legacy drafts but refuses an in-place Save until an explicit workspace file reopen', async () => {
    const path = 'legacy.graph.json'
    const text = JSON.stringify({ format: 'avenlo-graph', version: 1, name: path, nodes: [], edges: [] })
    const legacy = new GraphSessionStore('legacy-unidentified-scope', 'untitled')
    legacy.loadSynchronizedText(text, path, { workspaceFilePath: path })
    legacy.flush(true)
    const store = new GraphSessionStore(legacy.sessionId, 'untitled')
    const readGraph = vi.fn<GraphSelectionRemote['readGraph']>().mockResolvedValue({
      ok: true, value: { filePath: path, text, sha256: 'hash', workspaceId },
    })
    const writeGraph = vi.fn<GraphSelectionRemote['writeGraph']>().mockResolvedValue({
      ok: true, value: { filePath: path, text, sha256: 'written', workspaceId },
    })
    const remote = graphRemoteFixture({ readGraph, writeGraph })
    try {
      const before = store.getState()
      expect(await store.saveToWorkspace({ remote })).toEqual({ status: 'conflict' })
      expect(readGraph).not.toHaveBeenCalled()
      expect(writeGraph).not.toHaveBeenCalled()
      expect(store.getState().nodes).toEqual(before.nodes)
      expect(store.getState().status?.key).toBe('workspaceRebind')
      await store.openLinkedWorkspaceGraph(path, remote, new AbortController().signal)
      expect(await store.saveToWorkspace({ remote })).toMatchObject({ status: 'saved' })
      expect(writeGraph).toHaveBeenCalledWith(store.sessionId, path, expect.any(String), 'hash', workspaceId, undefined)
    } finally { store.flush(true) }
  })

  it('skips localStorage serialization during node dragging, debounces by 350ms, and flushes on beforeunload', () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    const store = getGraphSessionStore('session-drag-perf', '未命名图')

    // Simulate active drag frames (`dragging: true`): zero localStorage writes even past 350ms!
    store.setNodes(current => current.map((node, index) => (
      index === 0 ? { ...node, dragging: true, position: { x: 120, y: 200 } } : node
    )))
    store.setNodes(current => current.map((node, index) => (
      index === 0 ? { ...node, dragging: true, position: { x: 180, y: 240 } } : node
    )))
    vi.advanceTimersByTime(1000)
    expect(setItemSpy).not.toHaveBeenCalled()

    // End drag (`dragging: false`) followed by a rapid label edit within 100ms: coalesces into one 350ms flush!
    store.setNodes(current => current.map((node, index) => (
      index === 0 ? { ...node, dragging: false, position: { x: 220, y: 260 } } : node
    )), { markDirty: true })
    vi.advanceTimersByTime(100)
    store.setNodes(current => current.map((node, index) => (
      index === 0 ? relabel(node, '拖动后标题') : node
    )), { markDirty: true })
    expect(setItemSpy).not.toHaveBeenCalled()

    vi.advanceTimersByTime(GRAPH_PERSIST_DEBOUNCE_MS)
    expect(setItemSpy).toHaveBeenCalledTimes(2) // data key + :meta key once

    // Pending edit before 350ms flushes immediately on window beforeunload.
    setItemSpy.mockClear()
    store.setNodes(current => current.map((node, index) => (
      index === 0 ? relabel(node, '关闭前修改') : node
    )), { markDirty: true })
    expect(setItemSpy).not.toHaveBeenCalled()

    window.dispatchEvent(new Event('beforeunload'))
    expect(setItemSpy).toHaveBeenCalledTimes(2)
    const persisted = JSON.parse(localStorage.getItem(`${GRAPH_STORAGE_PREFIX}:session-drag-perf`) ?? '{}') as GraphFile
    expect(persisted.nodes[0]?.label).toBe('关闭前修改')
  })

  it('persists bounded baseGraph and up to 12 compact undo steps across store reopen', () => {
    const sessionId = 'session-reopen'
    const store = getGraphSessionStore(sessionId, '未命名图')
    const baseText = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: '基线图',
      graphType: 'knowledge',
      nodes: [{ id: 'n1', label: 'Step 0', x: 0, y: 0 }],
      edges: [],
    })
    store.loadSynchronizedText(baseText, 'base.graph.json')

    for (let step = 1; step <= 15; step += 1) {
      store.pushHistory()
      store.setNodes(current => current.map(node => relabel(node, `Step ${String(step)}`)), { markDirty: true })
    }
    store.flush(true)

    const rawMeta = JSON.parse(localStorage.getItem(`${GRAPH_STORAGE_PREFIX}:${sessionId}:meta`) ?? '{}') as {
      dirty: boolean
      baseGraph?: GraphFile
      history?: GraphFile[]
    }
    expect(rawMeta.dirty).toBe(true)
    expect(rawMeta.baseGraph?.nodes[0]?.label).toBe('Step 0')
    expect(rawMeta.history).toHaveLength(MAX_PERSISTED_HISTORY)

    // Clear in-memory cache and re-open from localStorage.
    resetGraphSessionStores()
    const reopened = getGraphSessionStore(sessionId, '未命名图')
    expect(reopened.getState().dirty).toBe(true)
    expect(reopened.getState().baseGraph?.nodes[0]?.label).toBe('Step 0')
    expect(reopened.getState().nodes[0]?.data.label).toBe('Step 15')
    expect(reopened.getState().history).toHaveLength(MAX_PERSISTED_HISTORY)

    reopened.undo()
    expect(reopened.getState().nodes[0]?.data.label).toBe('Step 14')
  })

  it('auto-merges non-conflicting external updates with one-step undo and reports conflict items on semantic collision', () => {
    const store = getGraphSessionStore('session-merge', '未命名图')
    const base: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Collab',
      nodes: [
        { id: 'a', label: 'Node A', x: 10, y: 20 },
        { id: 'b', label: 'Node B', x: 300, y: 20 },
      ],
      edges: [{ id: 'e1', source: 'a', target: 'b' }],
    }
    store.loadSynchronizedText(JSON.stringify(base), 'collab.graph.json')

    // User drags node `a` to (90, 140).
    store.pushHistory()
    store.setNodes(current => current.map(node => (
      node.id === 'a' ? { ...node, position: { x: 90, y: 140 } } : node
    )), { markDirty: true })

    // AI updates node `a` description/sources and adds node `c`.
    const aiUpdate: GraphFile = {
      ...base,
      nodes: [
        {
          id: 'a',
          label: 'Node A',
          description: 'AI enriched description',
          x: 10,
          y: 20,
          certainty: 'verified',
          sources: [{ kind: 'file', label: 'a.ts', path: 'src/a.ts', line: 7 }],
        },
        base.nodes[1]!,
        { id: 'c', label: 'Node C', x: 600, y: 20 },
      ],
      edges: [...base.edges, { id: 'e2', source: 'b', target: 'c' }],
    }

    const beforeFit = store.fitRevision
    const outcome = store.receiveExternalGraph(JSON.stringify(aiUpdate))
    expect(outcome).toBe('merged')
    expect(store.fitRevision).toBe(beforeFit + 1)
    expect(store.getState().status?.key).toBe('autoMerged')
    expect(store.getState().externalText).toBeUndefined()
    expect(store.getState().nodes.map(n => n.id)).toEqual(['a', 'b', 'c'])
    const mergedA = store.getState().nodes.find(n => n.id === 'a')
    expect(mergedA?.position).toEqual({ x: 90, y: 140 })
    expect(mergedA?.data).toMatchObject({
      description: 'AI enriched description',
      certainty: 'verified',
    })

    // Single undo reverts the auto-merge back to the user's pre-merge canvas!
    store.undo()
    expect(store.getState().nodes.map(n => n.id)).toEqual(['a', 'b'])
    expect(store.getState().nodes.find(n => n.id === 'a')?.position).toEqual({ x: 90, y: 140 })
    expect(store.getState().nodes.find(n => n.id === 'a')?.data.description).toBeUndefined()

    // Redo re-applies merged state, then user edits `b.label` while AI also edits `b.label` differently -> conflict!
    store.redo()
    store.pushHistory()
    store.setNodes(current => current.map(node => node.id === 'b' ? relabel(node, 'User B') : node), { markDirty: true })

    const conflictingAi: GraphFile = {
      ...aiUpdate,
      nodes: [...aiUpdate.nodes.map(node => (node.id === 'b' ? { ...node, label: 'AI B' } : node)),
        { id: 'd', label: 'AI independent', x: 1000, y: 20 }],
    }
    const conflictOutcome = store.receiveExternalGraph(JSON.stringify(conflictingAi))
    expect(conflictOutcome).toBe('conflict')
    expect(store.getState().conflictDetails).toHaveLength(1)
    expect(store.getState().conflictDetails[0]).toMatchObject({ id: 'b', label: 'User B', reason: 'both-modified' })
    expect(store.getState().conflictPreview?.nodes.find(node => node.id === 'd')?.label).toBe('AI independent')
    expect(store.getState().nodes.some(node => node.id === 'd')).toBe(false)
    store.acceptNonConflictingChanges()
    expect(store.getState().nodes.find(node => node.id === 'b')?.data.label).toBe('User B')
    expect(store.getState().nodes.some(node => node.id === 'd')).toBe(true)
    expect(store.getState().dirty).toBe(true)
    expect(store.getState().externalText).toBeUndefined()
  })

  it('merges the first AI workspace write into an edited new canvas and restores the binding on undo and redo', () => {
    const store = getGraphSessionStore('unbound-edit-first-write', 'draft.graph.json')
    store.setNodes([{ id: 'human', type: 'graph', position: { x: 10, y: 20 }, data: { label: 'User node' } }], { markDirty: true })
    store.setEdges([], { markDirty: true })
    const graph: GraphFile = {
      format: 'avenlo-graph', version: 1, name: 'ai.graph.json',
      nodes: [{ id: 'ai', label: 'AI node', x: 600, y: 300 }], edges: [],
    }
    const merge = store.receiveExternalGraph(JSON.stringify(graph), { workspaceFilePath: '.avenlo/graphs/ai.graph.json', sha256: 'ai-hash' })
    expect(merge).toBe('merged')
    expect(store.getState().nodes.map(node => node.id).sort()).toEqual(['ai', 'human'])
    expect(store.getState()).toMatchObject({ workspaceFilePath: '.avenlo/graphs/ai.graph.json', lastWriteSha256: 'ai-hash' })
    store.undo()
    expect(store.getState().nodes.map(node => node.id)).toEqual(['human'])
    expect(store.getState().workspaceFilePath).toBeUndefined()
    expect(store.getState().lastWriteSha256).toBeUndefined()
    store.redo()
    expect(store.getState()).toMatchObject({ workspaceFilePath: '.avenlo/graphs/ai.graph.json', lastWriteSha256: 'ai-hash' })
    store.flush(true)
    resetGraphSessionStores()
    const reopened = getGraphSessionStore('unbound-edit-first-write', 'draft.graph.json')
    reopened.undo()
    expect(reopened.getState().nodes.map(node => node.id)).toEqual(['human'])
    expect(reopened.getState().workspaceFilePath).toBeUndefined()
  })

  it('preserves a region link, opens its subgraph in the owning Session, and returns to the parent with undo', async () => {
    const parentPath = '.avenlo/graphs/main.graph.json', childPath = '.avenlo/graphs/child.graph.json'
    const parent: GraphFile = {
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'region', kind: 'frame', label: 'Subsystem', x: 0, y: 0, sources: [{ kind: 'file', label: 'Details', path: childPath }] }],
      edges: [],
    }
    const region = toNodes(parent)[0]
    if (!region) throw new Error('Missing graph region')
    expect(linkedWorkspaceGraph(region)).toBe(childPath)
    expect(fromGraph([region], []).nodes[0]?.sources?.[0]?.path).toBe(childPath)
    const child = { ...parent, nodes: [{ id: 'child', label: 'Internal step', x: 0, y: 0 }] }
    const store = getGraphSessionStore('linked-region-session', 'draft.graph.json')
    store.loadSynchronizedText(JSON.stringify(parent), 'main.graph.json', { workspaceFilePath: parentPath, sha256: 'main-hash' })
    const readGraph = vi.fn<GraphSelectionRemote['readGraph']>().mockResolvedValue({
      ok: true, value: { filePath: childPath, text: JSON.stringify(child), sha256: 'child-hash' },
    })
    const controller = new AbortController()
    await store.openLinkedWorkspaceGraph(childPath, { readGraph }, controller.signal)
    expect(readGraph).toHaveBeenCalledWith('linked-region-session', childPath, controller.signal)
    expect(store.getState().workspaceFilePath).toBe(childPath)
    store.undo()
    expect(store.getState().workspaceFilePath).toBe(parentPath)
    expect(store.getState().nodes[0]?.id).toBe('region')
  })

  it('syncs workspaceFilePath and lastWriteSha256 on acceptExternalVersion and keeps CAS intact for merges and saves', () => {
    const store = getGraphSessionStore('session-accept-external', '未命名图')
    const relabelNode = (node: ReturnType<typeof store.getState>['nodes'][number], label: string) => (
      node.type === 'graph' ? { ...node, data: { ...node.data, label } } : node
    )
    const graphA1: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'a.graph.json',
      nodes: [{ id: 'a', label: 'A1', x: 0, y: 0 }],
      edges: [],
    }
    const graphB1: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'b.graph.json',
      nodes: [
        { id: 'b', label: 'B1', x: 100, y: 100 },
        { id: 'c', label: 'C1', x: 200, y: 100 },
      ],
      edges: [],
    }

    store.loadSynchronizedText(JSON.stringify(graphA1), 'a.graph.json', {
      workspaceFilePath: 'maps/a.graph.json',
      sha256: 'sha-a1',
    })
    store.setNodes(current => current.map(node => relabelNode(node, 'User A')), { markDirty: true })

    // Conflict from a different workspace file preserves bound path/hash until user resolves.
    const diffOutcome = store.receiveExternalGraph(JSON.stringify(graphB1), {
      fileName: 'b.graph.json',
      workspaceFilePath: 'maps/b.graph.json',
      sha256: 'sha-b1',
    })
    expect(diffOutcome).toBe('conflict')
    expect(store.getState().workspaceFilePath).toBe('maps/a.graph.json')
    expect(store.getState().lastWriteSha256).toBe('sha-a1')

    // Accepting the external version updates both workspaceFilePath and lastWriteSha256 and clears conflict state.
    store.acceptExternalVersion()
    expect(store.getState().workspaceFilePath).toBe('maps/b.graph.json')
    expect(store.getState().lastWriteSha256).toBe('sha-b1')
    expect(store.getState().dirty).toBe(false)
    expect(store.getState().externalText).toBeUndefined()

    // Subsequent non-conflicting edit + external update merges cleanly against the accepted maps/b.graph.json baseline.
    store.setNodes(current => current.map(node => (node.id === 'b' ? relabelNode(node, 'User B2') : node)), { markDirty: true })
    const graphB2: GraphFile = {
      ...graphB1,
      nodes: graphB1.nodes.map(node => (node.id === 'c' ? { ...node, label: 'AI C2' } : node)),
    }
    const mergedOutcome = store.receiveExternalGraph(JSON.stringify(graphB2), {
      fileName: 'b.graph.json',
      workspaceFilePath: 'maps/b.graph.json',
      sha256: 'sha-b2',
    })
    expect(mergedOutcome).toBe('merged')
    expect(store.getState().workspaceFilePath).toBe('maps/b.graph.json')
    expect(store.getState().lastWriteSha256).toBe('sha-b2')

    // Same-file conflict: keepLocalOverExternal advances CAS hash to external version while keeping edits dirty.
    store.pushHistory()
    store.setNodes(current => current.map(node => (node.id === 'c' ? relabelNode(node, 'User C3') : node)), { markDirty: true })
    const graphB3: GraphFile = {
      ...graphB2,
      nodes: graphB2.nodes.map(node => (node.id === 'c' ? { ...node, label: 'AI C3' } : node)),
    }
    expect(store.receiveExternalGraph(JSON.stringify(graphB3), {
      fileName: 'b.graph.json',
      workspaceFilePath: 'maps/b.graph.json',
      sha256: 'sha-b3',
    })).toBe('conflict')
    expect(store.getState().lastWriteSha256).toBe('sha-b2')

    store.keepLocalOverExternal()
    expect(store.getState().workspaceFilePath).toBe('maps/b.graph.json')
    expect(store.getState().lastWriteSha256).toBe('sha-b3')
    expect(store.getState().dirty).toBe(true)
    expect(store.getState().externalText).toBeUndefined()
  })

  it('persists bound workspace graphs via remote.writeGraph, updates lastWriteSha256/dirty, and guards conflicts', async () => {
    const store = getGraphSessionStore('session-save-workspace', '未命名图')
    const relabelNode = (node: ReturnType<typeof store.getState>['nodes'][number], label: string) => (
      node.type === 'graph' ? { ...node, data: { ...node.data, label } } : node
    )
    const writeCalls: Array<{ sessionId: string; filePath: string; text: string; expectedHash: string | undefined }> = []
    let readHandler: (filePath: string) => Promise<GraphWorkspaceFilePayload> = async filePath => ({
      filePath, workspaceId,
      text: '',
      sha256: 'sha-init',
    })
    let writeHandler: (
      sessionId: string,
      filePath: string,
      text: string,
      expectedHash: string | undefined,
    ) => Promise<GraphWorkspaceFilePayload> = async (sessionId, filePath, text, expectedHash) => {
      writeCalls.push({ sessionId, filePath, text, expectedHash })
      return { filePath, text, sha256: 'sha-saved-2', workspaceId }
    }

    const fakeRemote: GraphSelectionRemote = {
      clear: async () => ({ ok: true, value: undefined }),
      current: async () => ({ ok: true, value: null }),
      update: async () => ({ ok: true, value: undefined }),
      readGraph: async (_sessionId, filePath) => ({ ok: true, value: await readHandler(filePath) }),
      writeGraph: async (sessionId, filePath, text, expectedHash) => ({
        ok: true,
        value: await writeHandler(sessionId, filePath, text, expectedHash),
      }),
      watch: () => {
        throw new Error('not needed')
      },
      watchWrites: () => {
        throw new Error('not needed')
      },
    }

    expect(await store.saveToWorkspace()).toEqual({ status: 'unavailable' })

    const initial: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'arch.graph.json',
      nodes: [{ id: 'n1', label: 'Gateway', x: 0, y: 0 }],
      edges: [],
    }
    store.loadSynchronizedText(JSON.stringify(initial), 'arch.graph.json', {
      workspaceFilePath: 'maps/arch.graph.json', workspaceId,
      sha256: 'sha-1',
    })
    store.setNodes(current => current.map(node => relabelNode(node, 'Gateway v2')), { markDirty: true })
    expect(store.getState().dirty).toBe(true)

    const saved = await store.saveToWorkspace({ remote: fakeRemote })
    expect(saved.status).toBe('saved')
    expect(writeCalls).toHaveLength(1)
    expect(writeCalls[0]?.filePath).toBe('maps/arch.graph.json')
    expect(writeCalls[0]?.expectedHash).toBe('sha-1')
    expect(store.getState().lastWriteSha256).toBe('sha-saved-2')
    expect(store.getState().dirty).toBe(false)
    expect(store.getState().status).toEqual({ key: 'saved' })

    // Pending external conflict blocks writeGraph and returns conflict outcome.
    store.setNodes(current => current.map(node => relabelNode(node, 'Local edit')), { markDirty: true })
    const conflictDisk: GraphFile = {
      ...initial,
      nodes: [{ id: 'n1', label: 'AI edit', x: 0, y: 0 }],
    }
    expect(store.receiveExternalGraph(JSON.stringify(conflictDisk), {
      fileName: 'arch.graph.json',
      workspaceFilePath: 'maps/arch.graph.json', workspaceId,
      sha256: 'sha-ai-3',
    })).toBe('conflict')
    expect(await store.saveToWorkspace({ remote: fakeRemote })).toEqual({ status: 'conflict' })
    expect(writeCalls).toHaveLength(1)

    // After reload when workspaceFilePath exists without lastWriteSha256, readGraph probes disk SHA-256 first.
    store.acceptExternalVersion()
    store.flush(true)
    resetGraphSessionStores()
    const reloaded = getGraphSessionStore('session-save-workspace', '未命名图')
    expect(reloaded.getState().workspaceFilePath).toBe('maps/arch.graph.json')
    expect(reloaded.getState().lastWriteSha256).toBeUndefined()

    readHandler = async filePath => ({
      filePath, workspaceId,
      text: JSON.stringify(conflictDisk, null, 2),
      sha256: 'sha-ai-3',
    })
    reloaded.setNodes(current => current.map(node => relabelNode(node, 'After reload')), { markDirty: true })
    const savedAfterReload = await reloaded.saveToWorkspace({ remote: fakeRemote })
    expect(savedAfterReload.status).toBe('saved')
    expect(writeCalls).toHaveLength(2)
    expect(writeCalls[1]?.expectedHash).toBe('sha-ai-3')
    expect(reloaded.getState().lastWriteSha256).toBe('sha-saved-2')
    expect(reloaded.getState().dirty).toBe(false)

    // Propagates unexpected write failures after marking saveFailed status.
    readHandler = async () => {
      throw new Error('图文件不存在：maps/arch.graph.json')
    }
    writeHandler = async () => {
      throw new Error('disk full')
    }
    reloaded.setNodes(current => current.map(node => relabelNode(node, 'Fail save')), { markDirty: true })
    await expect(reloaded.saveToWorkspace({ remote: fakeRemote })).rejects.toThrow('disk full')
    expect(reloaded.getState().status).toEqual({ key: 'saveFailed' })
    expect(reloaded.getState().dirty).toBe(true)
  })

  it('clears stale external conflict banner and notifies listeners when disk reverts to lastWriteSha256 or baseGraph', async () => {
    const store = getGraphSessionStore('session-revert-conflict', '未命名图')
    const relabelNode = (node: ReturnType<typeof store.getState>['nodes'][number], label: string) => (
      node.type === 'graph' ? { ...node, data: { ...node.data, label } } : node
    )
    const baseGraph: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'flow.graph.json',
      nodes: [{ id: 'n1', label: 'Base', x: 10, y: 20 }],
      edges: [],
    }
    const baseText = JSON.stringify(baseGraph, null, 2)
    const aiConflictGraph: GraphFile = {
      ...baseGraph,
      nodes: [{ id: 'n1', label: 'AI Proposal H1', x: 10, y: 20 }],
    }
    const aiConflictText = JSON.stringify(aiConflictGraph, null, 2)

    store.loadSynchronizedText(baseText, 'flow.graph.json', {
      workspaceFilePath: 'maps/flow.graph.json', workspaceId,
      sha256: 'H0',
    })
    store.pushHistory()
    store.setNodes(current => current.map(node => relabelNode(node, 'Local Draft')), { markDirty: true })

    // 1. AI writes H1 -> conflict banner opens.
    expect(store.receiveExternalGraph(aiConflictText, {
      fileName: 'flow.graph.json',
      workspaceFilePath: 'maps/flow.graph.json', workspaceId,
      sha256: 'H1',
    })).toBe('conflict')
    expect(store.getState().externalText).toBe(aiConflictText)
    expect(store.getState().externalSha256).toBe('H1')
    expect(store.getState().conflictDetails).toHaveLength(1)
    expect(store.getState().status?.key).toBe('externalConflict')

    const listener = vi.fn()
    const unsubscribe = store.subscribe(listener)

    // Replaying the exact same pending conflict H1 remains a quiet noop.
    expect(store.receiveExternalGraph(aiConflictText, {
      fileName: 'flow.graph.json',
      workspaceFilePath: 'maps/flow.graph.json', workspaceId,
      sha256: 'H1',
    })).toBe('noop')
    expect(listener).not.toHaveBeenCalled()
    expect(store.getState().externalText).toBe(aiConflictText)

    // 2. External disk reverts back to lastWriteSha256 (H0): clears stale conflict and notifies listeners!
    expect(store.receiveExternalGraph(baseText, {
      fileName: 'flow.graph.json',
      workspaceFilePath: 'maps/flow.graph.json', workspaceId,
      sha256: 'H0',
    })).toBe('noop')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.getState().externalText).toBeUndefined()
    expect(store.getState().externalSha256).toBeUndefined()
    expect(store.getState().conflictDetails).toEqual([])
    expect(store.getState().status).toBeUndefined()
    expect(store.getState().dirty).toBe(true)
    expect(store.getState().nodes[0]?.data.label).toBe('Local Draft')

    // 2b. Hashless fileHandle revert (no sha256) also clears a stale conflict and notifies listeners.
    expect(store.receiveExternalGraph(aiConflictText, { fileName: 'flow.graph.json' })).toBe('conflict')
    expect(store.getState().externalText).toBe(aiConflictText)
    listener.mockClear()
    expect(store.receiveExternalGraph(baseText, { fileName: 'flow.graph.json' })).toBe('noop')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.getState().externalText).toBeUndefined()
    expect(store.getState().conflictDetails).toEqual([])
    expect(store.getState().status).toBeUndefined()
    expect(store.getState().dirty).toBe(true)

    // 3. Also clears when hydrated without lastWriteSha256 (matched via baseGraph) and local edits are undone.
    store.flush(true)
    unsubscribe()
    resetGraphSessionStores()
    const rehydrated = getGraphSessionStore('session-revert-conflict', '未命名图')
    expect(rehydrated.getState().lastWriteSha256).toBeUndefined()
    expect(rehydrated.receiveExternalGraph(aiConflictText, {
      fileName: 'flow.graph.json',
      workspaceFilePath: 'maps/flow.graph.json', workspaceId,
      sha256: 'H1',
    })).toBe('conflict')
    expect(rehydrated.getState().externalText).toBe(aiConflictText)

    rehydrated.undo()
    expect(rehydrated.getState().dirty).toBe(false)
    const rehydratedListener = vi.fn()
    const unsubRehydrated = rehydrated.subscribe(rehydratedListener)

    expect(rehydrated.receiveExternalGraph(baseText, {
      fileName: 'flow.graph.json',
      workspaceFilePath: 'maps/flow.graph.json', workspaceId,
      sha256: 'H0',
    })).toBe('noop')
    expect(rehydratedListener).toHaveBeenCalledTimes(1)
    expect(rehydrated.getState().externalText).toBeUndefined()
    expect(rehydrated.getState().conflictDetails).toEqual([])
    expect(rehydrated.getState().status).toBeUndefined()
    expect(rehydrated.getState().dirty).toBe(false)
    expect(rehydrated.getState().lastWriteSha256).toBe('H0')
    unsubRehydrated()

    // 4. End-to-end watchWrites stream: H1 opens conflict, reverting to H0 via watchWrites clears it automatically.
    rehydrated.setNodes(current => current.map(node => relabelNode(node, 'Local Draft 2')), { markDirty: true })
    let diskPayload: GraphWorkspaceFilePayload = {
      filePath: 'maps/flow.graph.json', workspaceId,
      text: aiConflictText,
      sha256: 'H1',
    }
    const events: GraphFileWriteEvent[] = [
      { filePath: 'maps/flow.graph.json', workspaceId, sha256: 'H1', updatedAt: 1 },
      { filePath: 'maps/flow.graph.json', workspaceId, sha256: 'H0', updatedAt: 2 },
    ]
    const watchRemote: GraphSelectionRemote = {
      clear: async () => ({ ok: true, value: undefined }),
      current: async () => ({ ok: true, value: null }),
      update: async () => ({ ok: true, value: undefined }),
      readGraph: async () => ({ ok: true, value: diskPayload }),
      writeGraph: async (_sid, filePath, text) => ({ ok: true, value: { filePath, text, sha256: 'H2', workspaceId } }),
      watch: () => {
        throw new Error('not needed')
      },
      watchWrites: () => ({
        send: () => {},
        end: () => {},
        dispose: () => {},
        async *[Symbol.asyncIterator]() {
          yield events[0]!
          diskPayload = { filePath: 'maps/flow.graph.json', workspaceId, text: baseText, sha256: 'H0' }
          yield events[1]!
        },
      }),
    }
    const detach = rehydrated.attachSurface(watchRemote)
    for (let tick = 0; tick < 12; tick += 1) {
      await Promise.resolve()
    }
    expect(rehydrated.getState().externalText).toBeUndefined()
    expect(rehydrated.getState().conflictDetails).toEqual([])
    expect(rehydrated.getState().status).toBeUndefined()
    expect(rehydrated.getState().dirty).toBe(true)
    const savedAfterRevert = await rehydrated.saveToWorkspace({ remote: watchRemote })
    expect(savedAfterRevert.status).toBe('saved')
    detach()
  })

  it('retains documentMeta.parentGraph across clearing all nodes, setGraphType, and localStorage rehydration', () => {
    const sessionId = 'session-parent-meta'
    const store = getGraphSessionStore(sessionId, 'sub.graph.json')
    const childText = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Child Subgraph',
      parentGraph: '.avenlo/graphs/root.graph.json',
      nodes: [{ id: 'n1', label: 'Node 1', x: 50, y: 50 }],
      edges: [],
    })
    store.loadSynchronizedText(childText, 'sub.graph.json')
    expect(store.getState().documentMeta.parentGraph).toBe('.avenlo/graphs/root.graph.json')

    store.setGraphType('architecture')
    expect(store.getState().documentMeta.parentGraph).toBe('.avenlo/graphs/root.graph.json')

    // Clearing all nodes produces a fresh empty `[]`; `parentGraph` must still persist and rehydrate.
    store.setNodes(() => [], { markDirty: true })
    store.flush(true)
    const persisted = JSON.parse(localStorage.getItem(`${GRAPH_STORAGE_PREFIX}:${sessionId}`) ?? '{}') as GraphFile
    expect(persisted.parentGraph).toBe('.avenlo/graphs/root.graph.json')
    expect(persisted.nodes).toEqual([])

    resetGraphSessionStores()
    const reopened = getGraphSessionStore(sessionId, 'sub.graph.json')
    expect(reopened.getState().documentMeta.parentGraph).toBe('.avenlo/graphs/root.graph.json')
  })

  it('round-trips parentNodeId, prefers graph.name in openLinkedWorkspaceGraph, and prevents applyHostWrite hijacking or false conflicts', async () => {
    const sessionId = 'session-hierarchy-non-hijack'
    const parentPath = '.avenlo/graphs/docker.graph.json'
    const childPath = '.avenlo/graphs/containerd-89abcdef.graph.json'
    const shaParent1 = '1'.repeat(64)
    const shaParent2 = '2'.repeat(64)
    const shaChild1 = '3'.repeat(64)
    const shaChild2 = '4'.repeat(64)

    const parentInitial: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Docker 架构总览',
      graphType: 'architecture',
      nodes: [
        { id: 'n-cli', label: 'Docker CLI', x: 80, y: 100 },
        { id: 'n-containerd', label: 'Containerd', x: 500, y: 100 },
      ],
      edges: [{ id: 'e1', source: 'n-cli', target: 'n-containerd' }],
    }
    const parentLinked: GraphFile = {
      ...parentInitial,
      nodes: [
        { id: 'n-cli', label: 'Docker CLI', x: 80, y: 100 },
        { id: 'n-containerd', label: 'Containerd', x: 500, y: 100, childGraph: childPath },
      ],
    }
    const childDocV1: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Containerd 内部原理',
      graphType: 'architecture',
      parentGraph: parentPath,
      parentNodeId: 'n-containerd',
      nodes: [{ id: 'n-shim', label: 'Shim V2', x: 120, y: 80 }],
      edges: [],
    }
    const childDocV2: GraphFile = {
      ...childDocV1,
      nodes: [
        { id: 'n-shim', label: 'Shim V2', x: 120, y: 80 },
        { id: 'n-runc', label: 'runc', x: 540, y: 80 },
      ],
    }

    const disk = new Map<string, GraphWorkspaceFilePayload>([
      [parentPath, { filePath: parentPath, workspaceId, sha256: shaParent1, text: JSON.stringify(parentInitial) }],
      [childPath, { filePath: childPath, workspaceId, sha256: shaChild1, text: JSON.stringify(childDocV1) }],
    ])

    const queue: GraphFileWriteEvent[] = []
    let wakeWrite: (() => void) | undefined
    const pushWrite = (ev: GraphFileWriteEvent): void => {
      queue.push(ev)
      wakeWrite?.()
    }

    const remote = graphRemoteFixture({
      readGraph: async (_sid, path) => {
        const entry = disk.get(path)
        if (entry === undefined) throw new Error(`Missing mock graph ${path}`)
        return { ok: true, value: entry }
      },
      update: async () => ({ ok: true, value: undefined }),
      watch: (_sid, signal) => ({
        send() {},
        end() {},
        dispose() {},
        async *[Symbol.asyncIterator]() {
          yield null
          await new Promise<void>((resolve) => { signal?.addEventListener('abort', () => { resolve() }, { once: true }) })
        },
      }),
      watchWrites: (_sid, signal) => ({
        send() {},
        end() {},
        dispose() {},
        async *[Symbol.asyncIterator]() {
          while (signal?.aborted !== true) {
            const item = queue.shift()
            if (item !== undefined) {
              yield item
              continue
            }
            await new Promise<void>((resolve) => {
              wakeWrite = resolve
              signal?.addEventListener('abort', () => { resolve() }, { once: true })
            })
          }
        },
      }),
    })

    const store = getGraphSessionStore(sessionId, '未命名图')
    store.loadSynchronizedText(JSON.stringify(parentInitial), 'Docker 架构总览', {
      workspaceFilePath: parentPath,
      workspaceId,
      sha256: shaParent1,
    })
    const detachViewport = store.bindViewportReader(() => ({ x: 75, y: -30, zoom: 1.25 }))
    const release = store.attachWriteWatch(remote)

    try {
      await vi.advanceTimersByTimeAsync(0)
      // User drags n-cli to (140, 260) on parent canvas -> dirty: true!
      store.pushHistory()
      store.setNodes(
        nodes => nodes.map(node => (node.id === 'n-cli' ? { ...node, position: { x: 140, y: 260 } } : node)),
        { markDirty: true },
      )
      expect(store.getState().dirty).toBe(true)

      // AI creates child subgraph in background (openInCanvas: false) and updates parent's childGraph:
      disk.set(parentPath, { filePath: parentPath, workspaceId, sha256: shaParent2, text: JSON.stringify(parentLinked) })
      pushWrite({ filePath: parentPath, workspaceId, sha256: shaParent2, updatedAt: 10, streamId: 's1', sequence: 1 })
      pushWrite({
        filePath: childPath,
        workspaceId,
        sha256: shaChild1,
        updatedAt: 11,
        streamId: 's1',
        sequence: 2,
        openInCanvas: false,
      })

      await vi.advanceTimersByTimeAsync(0)

      // Canvas stays on parentPath with zero false conflict, user's (140, 260) move preserved, and childGraph live-merged!
      expect(store.getState().workspaceFilePath).toBe(parentPath)
      expect(store.getState().externalText).toBeUndefined()
      expect(store.getState().conflictDetails).toEqual([])
      expect(store.getState().nodes.find(node => node.id === 'n-cli')?.position).toEqual({ x: 140, y: 260 })
      expect(store.getState().nodes.find(node => node.id === 'n-containerd')?.data.childGraph).toBe(childPath)
      expect(store.workspaceGraphPaths()).toContain(childPath)

      // Opening the linked child graph prefers graph.name over hashed filename and preserves parentNodeId!
      await store.openLinkedWorkspaceGraph(childPath, remote, new AbortController().signal)
      expect(store.getState().workspaceFilePath).toBe(childPath)
      expect(store.getState().fileName).toBe('Containerd 内部原理')
      expect(store.getState().documentMeta.parentGraph).toBe(parentPath)
      expect(store.getState().documentMeta.parentNodeId).toBe('n-containerd')

      // Switch back to parentPath, make a local draft edit, then receive child write WITH openInCanvas: true:
      await store.openLinkedWorkspaceGraph(parentPath, remote, new AbortController().signal)
      expect(store.getState().fileName).toBe('Docker 架构总览')
      store.pushHistory()
      store.setNodes(nodes => nodes.map(node => (node.id === 'n-cli' ? relabel(node, 'Docker CLI Edited') : node)), {
        markDirty: true,
      })

      disk.set(childPath, { filePath: childPath, workspaceId, sha256: shaChild2, text: JSON.stringify(childDocV2) })
      pushWrite({
        filePath: childPath,
        workspaceId,
        sha256: shaChild2,
        updatedAt: 20,
        streamId: 's1',
        sequence: 3,
        openInCanvas: true,
      })
      await vi.advanceTimersByTimeAsync(0)

      // Active canvas cleanly switched to childPath after flushing parent draft + viewport!
      expect(store.getState().workspaceFilePath).toBe(childPath)
      expect(store.getState().fileName).toBe('Containerd 内部原理')
      expect(store.getState().nodes.map(node => node.id)).toEqual(['n-shim', 'n-runc'])

      // Returning to parentPath restores both flushed draft ("Docker CLI Edited") and viewport ({ x: 75, y: -30, zoom: 1.25 })!
      await store.openLinkedWorkspaceGraph(parentPath, remote, new AbortController().signal)
      expect(store.getState().nodes.find(node => node.id === 'n-cli')?.data.label).toBe('Docker CLI Edited')
      expect(store.workspaceViewport()).toEqual({ x: 75, y: -30, zoom: 1.25 })
    } finally {
      detachViewport()
      release()
    }
  })

  it('evicts idle session stores beyond MAX_CACHED_SESSION_STORES (20) via LRU while flushing drafts and keeping active subscribers', () => {
    expect(MAX_CACHED_SESSION_STORES).toBe(20)

    const pinnedActive = getGraphSessionStore('lru-pinned-active', 'pinned.graph.json')
    const unsubPinned = pinnedActive.subscribe(() => {})

    const oldestIdle = getGraphSessionStore('lru-idle-0', 'idle0.graph.json')
    oldestIdle.setNodes(nodes => nodes.map(node => relabel(node, 'Flushed Before Evict')), { markDirty: true })

    const recentTouch = getGraphSessionStore('lru-recent-touch', 'touch.graph.json')

    for (let i = 1; i <= 22; i += 1) {
      if (i === 10) {
        // Touch `lru-recent-touch` so it moves to the MRU tail and survives eviction.
        expect(getGraphSessionStore('lru-recent-touch', 'touch.graph.json')).toBe(recentTouch)
      }
      getGraphSessionStore(`lru-idle-${String(i)}`, `idle${String(i)}.graph.json`)
    }

    // Active subscriber was never evicted:
    expect(getGraphSessionStore('lru-pinned-active', 'pinned.graph.json')).toBe(pinnedActive)
    // Recently touched store survived within the 20-entry window:
    expect(getGraphSessionStore('lru-recent-touch', 'touch.graph.json')).toBe(recentTouch)

    // Oldest idle store was evicted from memory, but its pending draft was flushed to localStorage first:
    const rehydratedOldest = getGraphSessionStore('lru-idle-0', 'idle0.graph.json')
    expect(rehydratedOldest).not.toBe(oldestIdle)
    expect(rehydratedOldest.getState().nodes[0]?.data.label).toBe('Flushed Before Evict')

    unsubPinned()
  })

  it('does not 3-way merge an unbound dirty draft into an opened workspace file via openLinkedWorkspaceGraph', async () => {
    const parentPath = '.avenlo/graphs/master.graph.json'
    const diskDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Master Graph',
      nodes: [{ id: 'm-1', label: 'Master Node', x: 100, y: 100 }],
      edges: [],
    }
    const remote = graphRemoteFixture({
      readGraph: async (_sid, filePath) => ({
        ok: true,
        value: { filePath, workspaceId, sha256: 'a'.repeat(64), text: JSON.stringify(diskDoc) },
      }),
    })

    const store = getGraphSessionStore('unbound-dirty-open', 'untitled')
    store.setNodes(nodes => [
      ...nodes,
      { id: 'unbound-1', type: 'graph', position: { x: 20, y: 20 }, data: { label: 'Unbound Sticky' } },
    ], { markDirty: true })
    expect(store.getState().workspaceId).toBeUndefined()
    expect(store.getState().dirty).toBe(true)

    await store.openLinkedWorkspaceGraph(parentPath, remote, new AbortController().signal)
    const state = store.getState()
    expect(state.workspaceFilePath).toBe(parentPath)
    expect(state.workspaceId).toBe(workspaceId)
    expect(state.dirty).toBe(false)
    expect(state.externalText).toBeUndefined()
    expect(state.nodes.some(node => node.id === 'unbound-1')).toBe(false)
    expect(state.nodes.map(node => node.id)).toEqual(['m-1'])
  })

  it('preserves full 50-step Undo history and Redo future across parent and child subgraph switches in memory', async () => {
    const parentPath = '.avenlo/graphs/parent.graph.json'
    const childPath = '.avenlo/graphs/child.graph.json'
    const parentDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Parent',
      nodes: [{ id: 'p-1', label: 'Step 0', x: 0, y: 0, childGraph: childPath }],
      edges: [],
    }
    const childDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Child',
      nodes: [{ id: 'c-1', label: 'Child 0', x: 0, y: 0 }],
      edges: [],
    }
    const remote = graphRemoteFixture({
      readGraph: async (_sid, filePath) => ({
        ok: true,
        value: {
          filePath,
          workspaceId,
          sha256: filePath === parentPath ? '1'.repeat(64) : '2'.repeat(64),
          text: JSON.stringify(filePath === parentPath ? parentDoc : childDoc),
        },
      }),
    })

    const store = getGraphSessionStore('switch-full-history', 'untitled')
    const signal = new AbortController().signal
    await store.openLinkedWorkspaceGraph(parentPath, remote, signal)
    const initialHistoryLength = store.getState().history.length

    // Build 20 undoable steps (> MAX_PERSISTED_HISTORY = 12), then undo 3 to populate redo `future`.
    for (let step = 1; step <= 20; step += 1) {
      store.pushHistory()
      store.setNodes(nodes => nodes.map(node => relabel(node, `Step ${String(step)}`)), { markDirty: true })
    }
    store.undo()
    store.undo()
    store.undo()
    expect(store.getState().nodes[0]?.data.label).toBe('Step 17')
    expect(store.getState().history).toHaveLength(initialHistoryLength + 17)
    expect(store.getState().history.length).toBeGreaterThan(MAX_PERSISTED_HISTORY)
    expect(store.getState().future).toHaveLength(3)

    // Switch to child, edit child, then return to parent -> full 17+ undo + 3 redo steps survive!
    await store.openLinkedWorkspaceGraph(childPath, remote, signal)
    expect(store.getState().workspaceFilePath).toBe(childPath)
    store.pushHistory()
    store.setNodes(nodes => nodes.map(node => relabel(node, 'Child 1')), { markDirty: true })

    await store.openLinkedWorkspaceGraph(parentPath, remote, signal)
    expect(store.getState().workspaceFilePath).toBe(parentPath)
    expect(store.getState().nodes[0]?.data.label).toBe('Step 17')
    expect(store.getState().history).toHaveLength(initialHistoryLength + 17)
    expect(store.getState().future).toHaveLength(3)

    store.redo()
    expect(store.getState().nodes[0]?.data.label).toBe('Step 18')
    store.redo()
    store.redo()
    expect(store.getState().nodes[0]?.data.label).toBe('Step 20')

    for (let back = 20; back >= 1; back -= 1) {
      store.undo()
    }
    expect(store.getState().nodes[0]?.data.label).toBe('Step 0')
  })

  it('keeps the untouched default starter graph clean across initial mount, legacy storage hydration, and undo back to baseline', () => {
    const store = getGraphSessionStore('starter-clean-check', 'untitled')
    expect(store.getState().dirty).toBe(false)
    expect(store.getState().status).toBeUndefined()

    // Edit and undo back to untouched starter graph -> returns clean (dirty=false)
    store.pushHistory()
    store.setNodes(nodes => nodes.map((node, idx) => (idx === 0 ? relabel(node, '已修改节点') : node)), { markDirty: true })
    expect(store.getState().dirty).toBe(true)
    store.undo()
    expect(store.getState().dirty).toBe(false)

    // Legacy localStorage payload storing an untouched starter graph with dirty:true rehydrates cleanly
    const legacyId = 'starter-legacy-rehydrate'
    const starterGraph = fromGraph(store.getState().nodes, store.getState().edges, 'untitled')
    localStorage.setItem(`${GRAPH_STORAGE_PREFIX}:${legacyId}`, JSON.stringify(starterGraph))
    localStorage.setItem(`${GRAPH_STORAGE_PREFIX}:${legacyId}:meta`, JSON.stringify({
      dirty: true,
      name: 'untitled',
    }))
    resetGraphSessionStores()
    const rehydrated = getGraphSessionStore(legacyId, 'untitled')
    expect(rehydrated.getState().dirty).toBe(false)
    expect(rehydrated.getState().status).toBeUndefined()
  })
})
