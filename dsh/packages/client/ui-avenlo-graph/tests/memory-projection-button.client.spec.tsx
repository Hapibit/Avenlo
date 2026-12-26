// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import type { MemoryProjectionEntryDto } from '@deepseek-ai/dsh-avenlo-graph/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyMemorySnapshotToStore,
  buildMemoryGraphDocument,
  dispatchMemoryGraphProjection,
  MEMORY_GRAPH_PROJECT_EVENT,
  MemoryGraphViewButton,
  readMemoryGraphProjectEvent,
} from '../src/client/MemoryGraphViewButton.tsx'
import { zh } from '../src/client/locales.ts'
import { getGraphSessionStore, resetGraphSessionStores } from '../src/client/session-store.ts'

describe('MemoryGraphViewButton & client memory projection helpers', () => {
  beforeEach(() => {
    resetGraphSessionStores()
    localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    resetGraphSessionStores()
    vi.restoreAllMocks()
  })

  const sampleEntries: readonly MemoryProjectionEntryDto[] = [
    {
      id: 'mem-a',
      text: 'Prefer declarative UI snapshots over manual DOM mutation',
      scene: 'Engineering',
      topic: 'UI',
      trustTier: 'verified',
      relations: [{ targetId: 'mem-b', label: 'supports', kind: 'dependency' }],
    },
    {
      id: 'mem-b',
      text: 'Keep store transitions atomic and undoable',
      scene: 'Engineering',
      topic: 'State',
      trustTier: 'high',
    },
  ]

  it('builds a valid GraphFile and loads it undoably into GraphSessionStore on click', () => {
    const store = getGraphSessionStore('mem-test-session', 'Starter')
    const starterNodeCount = store.getState().nodes.length
    expect(starterNodeCount).toBeGreaterThan(0)

    const onProjected = vi.fn()
    render(
      <MemoryGraphViewButton
        entries={sampleEntries}
        options={{ name: 'Session Memory Snapshot' }}
        store={store}
        t={key => zh[key]}
        onProjected={onProjected}
      />,
    )

    const button = document.querySelector('[data-memory-graph-view-button]') as HTMLButtonElement
    expect(button).not.toBeNull()
    expect(button.disabled).toBe(false)

    fireEvent.click(button)
    expect(onProjected).toHaveBeenCalledTimes(1)

    const next = store.getState()
    expect(next.fileName).toBe('Session Memory Snapshot')
    expect(next.graphType).toBe('knowledge')
    expect(next.nodes.some(node => node.id === 'mem-a')).toBe(true)
    expect(next.nodes.some(node => node.id === 'mem-b')).toBe(true)
    expect(next.edges).toHaveLength(1)
    expect(next.history.length).toBeGreaterThan(0)

    store.undo()
    expect(store.getState().nodes.length).toBe(starterNodeCount)
  })

  it('disables button when entries are empty and dispatches window events when store is absent', () => {
    const emptyRender = render(<MemoryGraphViewButton entries={[]} />)
    const emptyButton = emptyRender.container.querySelector('[data-memory-graph-view-button]') as HTMLButtonElement
    expect(emptyButton.disabled).toBe(true)

    const received: string[] = []
    const listener = (event: Event): void => {
      const parsed = readMemoryGraphProjectEvent(event)
      if (parsed !== undefined) received.push(parsed.title)
    }
    window.addEventListener(MEMORY_GRAPH_PROJECT_EVENT, listener)
    try {
      const built = buildMemoryGraphDocument(sampleEntries, { name: 'Dispatched Memory' })
      expect(built.nodes.length).toBeGreaterThan(2)
      dispatchMemoryGraphProjection(sampleEntries, { name: 'Dispatched Memory' })
      expect(received).toEqual(['Dispatched Memory'])

      const directStore = getGraphSessionStore('direct-session', 'Before')
      applyMemorySnapshotToStore(directStore, sampleEntries, { name: 'Direct Memory' })
      expect(directStore.getState().fileName).toBe('Direct Memory')
    } finally {
      window.removeEventListener(MEMORY_GRAPH_PROJECT_EVENT, listener)
    }
  })
})
