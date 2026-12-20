/** The shipped RAGLite profile retains its embedding settings controls. */

import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { expect, it } from 'vitest'
import { withDefaultWeb, webGet, webRequest } from './default-web-process.ts'
import { prepareRaglite } from './fixtures/knowledge-bundle.ts'

interface Form {
  ns: string
  revision: number
  value: Record<string, unknown>
  user: Record<string, unknown>
  schema: z
}

function profilePatchPath(root: string): string {
  return join(root, 'home', 'profiles', 'web', 'cordis.patch.yml')
}

async function connectOwner(url: string, signal: AbortSignal) {
  const auth = await webGet(url, signal)
  const cookie = auth.headers['set-cookie']?.[0]?.split(';', 1)[0]
  if (cookie === undefined) throw new Error('Web did not issue the owner authentication cookie')

  return {
    cookie,
    rpc: async <Value>(method: string, args: Record<string, unknown>): Promise<Value> => {
      const rpcId = randomUUID()
      const reply = await webRequest(new URL(`/api/${method}`, url), signal, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
      })
      expect(reply.status, reply.text).toBe(200)
      const envelope = JSON.parse(reply.text) as {
        result: { ok: true; value: Value } | { ok: false; error: { message: string } }
      }
      if (!envelope.result.ok) throw new Error(`${method}: ${envelope.result.error.message}`)
      return envelope.result.value
    },
  }
}

it('updates and resets dense retrieval through the RAGLite profile', async (test) => {
  const firstSource = '# Astronomy\n\nStars appear in this document.\n'
  const secondSource = '# Gardening\n\nSeedlings appear in this document.\n'
  const query = 'ultrasonictestquery'
  const requests: string[] = []
  const server = createServer((request, reply) => {
    request.setEncoding('utf8')
    let text = ''
    request.on('data', (chunk: string) => { text += chunk })
    request.once('end', () => {
      const { model, input } = JSON.parse(text) as { model: string; input: string[] }
      requests.push(model)
      const preferred = model === 'model-one' ? 'Stars' : 'Seedlings'
      reply.setHeader('content-type', 'application/json')
      reply.end(JSON.stringify({ data: input.map((item, index) => ({
        index, embedding: item === query || item.includes(preferred) ? [1, 0] : [0, 1],
      })) }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Local embeddings test server did not bind to TCP')
  const endpoint = `http://127.0.0.1:${address.port}/v1/embeddings`
  try {
    await withDefaultWeb(test, async ({ root, url }) => {
      const workspaceRoot = join(root, 'workspace')
      await mkdir(workspaceRoot)
      const { cookie, rpc: owner } = await connectOwner(url, test.signal)
      const { workspace: { workspaceId } } = await owner<{ workspace: { workspaceId: string } }>(
        'workspace/create', { request: { path: workspaceRoot } },
      )
      for (const [name, content] of [['astronomy.md', firstSource], ['gardening.md', secondSource]] as const) {
        const queryParams = new URLSearchParams({ workspaceId, name })
        const upload = await webRequest(new URL(`/api/avenlo/knowledge/upload?${queryParams}`, url), test.signal, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/octet-stream' },
          body: content,
        })
        expect(upload.status, upload.text).toBe(200)
      }
      const search = () => owner<{ retrievalMode: string; hits: Array<{ path: string; sha256: string }> }>(
        'avenloKnowledge/searchWorkspaceIndex', { workspaceId, query },
      )
      const sync = () => owner('avenloKnowledge/syncWorkspace', { workspaceId })
      async function readForm(): Promise<Form> {
        const { namespaces } = await owner<{ namespaces: Form[] }>('settings/describe', {})
        const form = namespaces.find(item => item.ns === 'avenlo-knowledge')
        expect(form, 'The compatibility Host publishes the knowledge embedding settings').toBeDefined()
        return form!
      }
      const mutate = (revision: number, ops: readonly object[]) => owner<Form>(
        'settings/mutate', { ns: 'avenlo-knowledge', expectedRevision: revision, ops },
      )
      const set = (revision: number, value: object) => mutate(revision, [{ op: 'set', path: ['localEmbedding'], value }])

      expect(await search()).toMatchObject({ retrievalMode: 'lexical', hits: [] })
      const initial = await readForm()
      expect(Object.keys(new z(initial.schema).dict ?? {})).toEqual([
        'localEmbedding',
        'embeddingMode',
        'bailianEmbedding',
        'rerankMode',
        'localRerank',
        'bailianRerank',
        'localPdfOcr',
      ])
      expect(new z(initial.schema)(initial.value)).toEqual({ localEmbedding: {} })
      expect(initial.value).toEqual({ localEmbedding: {} })
      const patch = profilePatchPath(root)
      const initialPatch = await readFile(patch, 'utf8')
      for (const invalid of [
        { endpoint },
        { endpoint, model: '   ' },
        { endpoint: '/v1/embeddings', model: 'model-one' },
        { endpoint: 'http://192.0.2.1/v1/embeddings', model: 'model-one' },
        { endpoint: endpoint.replace('127.0.0.1', 'placeholder@127.0.0.1'), model: 'model-one' },
        { endpoint: `${endpoint}?`, model: 'model-one' },
        { endpoint: `${endpoint}#fragment`, model: 'model-one' },
      ]) {
        await expect(set(initial.revision, invalid)).rejects.toThrow()
      }
      await expect(mutate(initial.revision, [{ op: 'set', path: ['maxIndexedFiles'], value: 1 }])).rejects.toThrow()
      expect(await readForm()).toMatchObject({ revision: initial.revision, value: initial.value, user: initial.user })
      expect(await readFile(patch, 'utf8')).toBe(initialPatch)
      expect(requests).toEqual([])

      const first = await mutate(initial.revision, [
        { op: 'set', path: ['localEmbedding', 'endpoint'], value: endpoint },
        { op: 'set', path: ['localEmbedding', 'model'], value: 'model-one' },
      ])
      expect(first).toMatchObject({ value: { localEmbedding: { endpoint, model: 'model-one' } } })
      expect(new z(first.schema)(first.value)).toEqual(first.value)
      await sync()
      expect(await search()).toMatchObject({ retrievalMode: 'vector', hits: [{
        path: '.avenlo/knowledge/astronomy.md', sha256: createHash('sha256').update(firstSource).digest('hex'),
      }] })
      const second = await set(first.revision, { endpoint, model: 'model-two' })
      await expect(set(first.revision, { endpoint, model: 'model-one' })).rejects.toThrow()
      expect(await readFile(patch, 'utf8')).toContain('model: model-two')
      await sync()
      expect(await search()).toMatchObject({ retrievalMode: 'vector', hits: [{
        path: '.avenlo/knowledge/gardening.md', sha256: createHash('sha256').update(secondSource).digest('hex'),
      }] })

      expect(await mutate(second.revision, [{ op: 'unset', path: ['localEmbedding'] }]))
        .toMatchObject({ value: {}, user: {} })
      const resetPatch = await readFile(patch, 'utf8')
      expect(resetPatch).not.toContain('localEmbedding')
      expect(resetPatch).toContain('maxIndexedFiles: 20')
      const requestCount = requests.length
      expect(await search()).toMatchObject({ retrievalMode: 'lexical', hits: [] })
      expect(requests).toHaveLength(requestCount)
    }, {
      async prepare(root) {
        await prepareRaglite(root)
        const patch = profilePatchPath(root)
        await mkdir(join(root, 'home', 'profiles', 'web'), { recursive: true })
        await writeFile(patch, '- id: avenlo-knowledge\n  config:\n    maxIndexedFiles: 20\n    localEmbedding: {}\n')
      },
    })
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) resolve()
        else reject(error)
      })
    })
  }
})
