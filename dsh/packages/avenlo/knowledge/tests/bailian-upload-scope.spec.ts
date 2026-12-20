import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import { disposeAllKnowledgeWorkers } from '../src/shared/sqlite-worker.ts'
import { computeWorkspaceHash } from '../src/workspace.ts'

function textUpload(name: string, content: string) {
  return {
    name,
    body: new Response(content).body,
    signal: new AbortController().signal,
    validateWorkspace: async () => {},
    reportIncomplete: (error: unknown) => { throw error },
  }
}

it('limits cloud embedding to the authorized knowledge directory across uploads, updates and model switches', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'knowledge-bailian-scope-')))
  const workspace = join(root, 'workspace')
  const stateDir = join(root, 'raglite-state')
  await Promise.all([mkdir(workspace), mkdir(stateDir)])
  let healthy = true
  let modelKey = 'test-cloud-model-a'
  const embed = vi.fn(async (texts: readonly string[]) => {
    if (!healthy) throw new Error('synthetic service failure')
    return texts.map(() => [1, 0])
  })
  let first: RagliteWorkspaceStore | undefined
  let reopened: RagliteWorkspaceStore | undefined
  try {
    const engine = createNodeRagliteEngine(stateDir, () => ({
      modelKey,
      documentScope: 'knowledge-directory',
      embed,
    }))
    const createStore = () => new RagliteWorkspaceStore(
      workspace,
      computeWorkspaceHash(workspace),
      stateDir,
      engine,
      { workspaceId: 'ws-bailian', bailianEmbedding: true },
    )
    first = createStore()

    // Non-knowledge-directory paths must never reach the scoped cloud embedding provider.
    await engine.replaceWithMode?.({
      path: 'secret.md',
      sha256: 'a'.repeat(64),
      format: 'text',
      chunks: [{ text: 'project-only-secret' }],
    })
    expect(embed).not.toHaveBeenCalled()

    const uploaded = await first.importOriginal(textUpload('document.md', 'owner document alpha'))
    expect(embed).toHaveBeenCalledExactlyOnceWith(['owner document alpha'], expect.any(AbortSignal))
    expect(uploaded.file?.status).toBe('indexed')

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
    expect(embed.mock.calls.map(([text]) => text)).toEqual([['owner document alpha']])
    const vector = await reopened.search('semanticquery')
    expect(vector.retrievalMode).toBe('vector')
    expect(vector.hits.map(hit => hit.path)).toContain(uploaded.path)

    embed.mockClear()
    await reopened.importOriginal({
      ...textUpload('document.md', 'replacement memo'),
      ...(uploaded.file?.sha256 === undefined ? {} : { expectedSha256: uploaded.file.sha256 }),
      ...(uploaded.file?.revisionId === undefined ? {} : { expectedRevisionId: uploaded.file.revisionId }),
    })
    const changed = await reopened.search('replacement')
    expect(changed.retrievalMode).toBe('hybrid')
    expect(changed.hits.map(hit => hit.path)).toContain(uploaded.path)
    expect(embed.mock.calls.map(([text]) => text)).toEqual([['replacement memo'], ['replacement']])

    healthy = false
    const fallback = await first.importOriginal(textUpload('keyword-fallback.md', 'still searchable document'))
    expect(fallback).toMatchObject({ file: { status: 'indexed' }, bailianEmbeddingFailed: true })
  } finally {
    await first?.close()
    await reopened?.close()
    closeRagliteDatabases()
    await disposeAllKnowledgeWorkers()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
