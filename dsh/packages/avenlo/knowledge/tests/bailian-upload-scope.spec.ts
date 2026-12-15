import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { codfishBackend } from '../src/codfish/backend.ts'
import { closeCodfishDatabases, disposeAllKnowledgeWorkers } from '../src/codfish/index.ts'
import { WorkspaceKnowledgeStore } from '../src/store.ts'
import { computeWorkspaceHash } from '../src/workspace.ts'

it('limits cloud embedding to the authorized knowledge directory across uploads, updates and model switches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-bailian-scope-'))
  vi.stubEnv('DSH_HOME', join(root, 'home'))
  let healthy = true
  let modelKey = 'test-cloud-model-a'
  const embed = vi.fn(async (texts: readonly string[]) => {
    if (!healthy) throw new Error('synthetic service failure')
    return texts.map(() => [1, 0])
  })
  let first: WorkspaceKnowledgeStore | undefined
  let reopened: WorkspaceKnowledgeStore | undefined
  try {
    const directory = join(root, 'workspace')
    await mkdir(join(directory, '.avenlo', 'knowledge'), { recursive: true })
    const workspace = await realpath(directory)
    await writeFile(join(workspace, 'secret.md'), 'project-only-secret')
    const createStore = () => new WorkspaceKnowledgeStore(workspace, computeWorkspaceHash(workspace), codfishBackend, {},
      () => ({ modelKey, documentScope: 'knowledge-directory', embed }))
    first = createStore()
    await first.sync()
    expect(embed).not.toHaveBeenCalled()
    await first.search('project-only-secret')
    expect(embed).not.toHaveBeenCalled()
    await writeFile(join(workspace, '.avenlo', 'knowledge', 'existing.md'), 'existing library document')
    await first.sync()
    expect(embed).toHaveBeenCalledExactlyOnceWith(['existing library document'], undefined)
    embed.mockClear()
    const uploaded = await first.importOriginal({
      name: 'document.md', body: new Response('owner document alpha').body, signal: new AbortController().signal,
      validateWorkspace: async () => {}, reportIncomplete: (error) => { throw error },
    })
    expect(embed).toHaveBeenCalledExactlyOnceWith(['owner document alpha'], expect.any(AbortSignal))

    modelKey = 'test-cloud-model-b'
    reopened = createStore()
    embed.mockClear()
    healthy = false
    expect(await reopened.sync()).toMatchObject({ bailianEmbeddingFailed: true })
    expect(embed.mock.calls.map(([text]) => text)).toEqual([['owner document alpha']])
    expect(await reopened.search('alpha')).toMatchObject({ retrievalMode: 'lexical', bailianEmbeddingFailed: true })
    healthy = true
    embed.mockClear()
    await reopened.sync()
    expect(embed.mock.calls.map(([text]) => text)).toEqual([['owner document alpha'], ['existing library document']])
    const vector = await reopened.search('semanticquery')
    expect(vector.retrievalMode).toBe('vector')
    expect(vector.hits.map(hit => hit.path)).toContain(uploaded.path)

    embed.mockClear()
    await writeFile(join(workspace, uploaded.path), 'replacement memo')
    const changed = await reopened.search('replacement')
    expect(changed.retrievalMode).toBe('hybrid')
    expect(changed.hits.map(hit => hit.path)).toContain(uploaded.path)
    expect(embed.mock.calls.map(([text]) => text)).toEqual([['replacement memo'], ['replacement']])
    healthy = false
    const fallback = await first.importOriginal({
      name: 'keyword-fallback.md', body: new Response('still searchable document').body, signal: new AbortController().signal,
      validateWorkspace: async () => {}, reportIncomplete: (error) => { throw error },
    })
    expect(fallback).toMatchObject({ file: { status: 'indexed' }, bailianEmbeddingFailed: true })
  } finally {
    await first?.close()
    await reopened?.close()
    closeCodfishDatabases()
    await disposeAllKnowledgeWorkers()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
