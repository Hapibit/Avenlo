import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { describe, expect, it, vi } from 'vitest'
import { createEmbeddingSettings, type KnowledgeProfileConfig } from '../src/client/embedding-settings.ts'

const storedEmbedding = { endpoint: 'http://127.0.0.1:1234/v1/embeddings', model: 'test-model-a' }
const initial: ConfigFormSnapshot<KnowledgeProfileConfig> = {
  value: { localEmbedding: storedEmbedding }, status: 'ready', writable: true, revision: 5,
  user: { localEmbedding: storedEmbedding }, base: {},
}

function setup(snapshot = initial) {
  const source = createSnapshotStore(snapshot)
  const mutate = vi.fn<ConfigForm<KnowledgeProfileConfig>['mutate']>().mockResolvedValue(true)
  const profile: ConfigForm<KnowledgeProfileConfig> = {
    getSnapshot: () => source.getSnapshot(), subscribe: listener => source.subscribe(listener),
    mutate, set: vi.fn(), unset: vi.fn(),
  }
  const form = createEmbeddingSettings(profile)
  return { source, form, mutate }
}

describe('local embedding settings', () => {
  it('unsets the entire optional embedding pair when both overrides are cleared', async () => {
    const { form, mutate } = setup()
    try {
      form.actions.resetField('endpoint')
      form.actions.save()
      expect(mutate).not.toHaveBeenCalled()
      form.actions.resetField('model')
      form.actions.save()
      expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: 'unset', path: ['localEmbedding'] }], 5)
    } finally {
      form.dispose()
    }
  })

  it('accepts http://localhost loopback endpoints for local embeddings', () => {
    const { form, mutate } = setup({
      value: {},
      status: 'ready',
      writable: true,
      revision: 3,
      user: {},
      base: {},
    })
    try {
      form.actions.edit('mode', 'local')
      form.actions.edit('endpoint', 'http://localhost:11434/v1/embeddings')
      form.actions.edit('model', 'nomic-embed-text')
      expect(form.store.getSnapshot().invalid).toBe(false)
      form.actions.save()
      expect(mutate).toHaveBeenCalledExactlyOnceWith([
        { op: 'set', path: ['localEmbedding', 'endpoint'], value: 'http://localhost:11434/v1/embeddings' },
        { op: 'set', path: ['localEmbedding', 'model'], value: 'nomic-embed-text' },
        { op: 'set', path: ['embeddingMode'], value: 'local' },
      ], 3)
    } finally {
      form.dispose()
    }
  })

  it('keeps a draft after a conflict until the user discards it and reloads accepted values', async () => {
    const { source, form, mutate } = setup()
    try {
      form.actions.edit('model', 'draft-model')
      source.set({ ...initial, revision: 6, value: { localEmbedding: { ...storedEmbedding, model: 'changed-model' } } })
      mutate.mockResolvedValueOnce(false)
      form.actions.save()
      await vi.waitFor(() => { expect(form.store.getSnapshot().failed).toBe(true) })
      expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: 'set', path: ['localEmbedding', 'model'], value: 'draft-model' }], 5)
      expect(form.store.getSnapshot().model.text).toBe('draft-model')
      form.actions.discard()
      expect(form.store.getSnapshot().model.text).toBe('changed-model')
      form.actions.edit('model', 'new-draft')
      form.actions.save()
      expect(mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['localEmbedding', 'model'], value: 'new-draft' }], 6)
    } finally {
      form.dispose()
    }
  })
})

describe('Bailian embedding settings', () => {
  it('saves the explicit cloud mode together with its selected model and keeps the local configuration', () => {
    const { form, mutate } = setup()
    try {
      expect(form.store.getSnapshot().mode).toBe('local')
      form.actions.edit('mode', 'bailian')
      expect(mutate).not.toHaveBeenCalled()
      form.actions.edit('region', 'singapore')
      form.actions.edit('workspaceIds', '["fixture-workspace"]')
      form.actions.edit('bailianModel', 'qwen3.7-text-embedding-flash')
      form.actions.save()
      expect(mutate).not.toHaveBeenCalled()
      form.actions.edit('bailianModel', 'qwen3.7-text-embedding')
      form.actions.save()
      expect(mutate).toHaveBeenCalledExactlyOnceWith([
        { op: 'set', path: ['bailianEmbedding'], value: { region: 'singapore', model: 'qwen3.7-text-embedding', workspaceIds: ['fixture-workspace'] } },
        { op: 'set', path: ['embeddingMode'], value: 'bailian' },
      ], 5)
    } finally {
      form.dispose()
    }
  })

  it('updates only the chosen workspace authorization and rejects a stale profile revision', async () => {
    const value: KnowledgeProfileConfig = {
      ...initial.value,
      embeddingMode: 'bailian',
      bailianEmbedding: { workspaceIds: ['first-workspace', 'second-workspace'], region: 'singapore', model: 'text-embedding-v4' },
    }
    const { source, form, mutate } = setup({ ...initial, value, user: value })
    try {
      const { workspaceIds } = form.store.getSnapshot()
      form.actions.edit('workspaceIds', JSON.stringify(workspaceIds.filter(id => id !== 'first-workspace')))
      source.set({ ...initial, value, user: value, revision: 6 })
      mutate.mockResolvedValueOnce(false)
      form.actions.save()
      await vi.waitFor(() => { expect(form.store.getSnapshot().failed).toBe(true) })
      expect(mutate).toHaveBeenCalledExactlyOnceWith([
        { op: 'set', path: ['bailianEmbedding'], value: {
          workspaceIds: ['second-workspace'], region: 'singapore', model: 'text-embedding-v4',
        } },
      ], 5)
      form.actions.discard()
      expect(form.store.getSnapshot().workspaceIds).toEqual(['first-workspace', 'second-workspace'])
    } finally {
      form.dispose()
    }
  })
})
