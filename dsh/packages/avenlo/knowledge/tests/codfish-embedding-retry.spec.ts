import { once } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { WorkspaceKnowledgeStore } from '../src/codfish/backend.ts'
import { createLocalEmbeddingProvider } from '../src/local-embedding.ts'
import { computeWorkspaceHash } from '../src/workspace.ts'

it('manually fills missing vectors after local service recovery without resending complete unchanged sources', async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'codfish-embedding-retry-')))
  const home = await mkdtemp(join(tmpdir(), 'codfish-embedding-home-'))
  let healthy = false
  const inputs: string[] = []
  const query = 'semanticlookup'
  const server = createServer((request, response) => {
    request.setEncoding('utf8')
    let body = ''
    request.on('data', (chunk: string) => { body += chunk })
    request.once('end', () => {
      const { input } = JSON.parse(body) as { input: string[] }
      inputs.push(...input)
      if (!healthy && input.some(text => text.includes('seedlings'))) {
        response.writeHead(503).end()
        return
      }
      response.end(JSON.stringify({ data: input.map((text, index) => ({
        index, embedding: text === query || text.includes('seedlings') ? [1, 0] : [0, 1],
      })) }))
    })
  })
  vi.stubEnv('DSH_HOME', home)
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Test service did not bind to TCP')
    const endpoint = `http://127.0.0.1:${address.port}/embeddings`
    await writeFile(join(workspace, 'a.md'), 'astronomy and stars')
    await writeFile(join(workspace, 'b.md'), 'gardening and seedlings')
    const store = new WorkspaceKnowledgeStore(workspace, computeWorkspaceHash(workspace), {},
      createLocalEmbeddingProvider({ endpoint, model: 'test-model' }))
    try {
      await store.sync()
      expect((await store.search(query)).hits).toEqual([])
      expect(inputs).toContain(query)
      healthy = true
      inputs.length = 0
      expect(await store.sync()).toMatchObject({ added: [], updated: [], removed: [] })
      expect((await store.search(query)).hits.map(hit => hit.path)).toEqual(['b.md'])
      // Unchanged sources are not resent and the repeated query hits the in-memory query embedding cache.
      expect(inputs).toEqual(['gardening and seedlings'])
    } finally {
      await store.close()
    }
  } finally {
    vi.unstubAllEnvs()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) resolve()
        else reject(error)
      })
    })
    await Promise.all([workspace, home].map(path => rm(path, { recursive: true, force: true })))
  }
})
