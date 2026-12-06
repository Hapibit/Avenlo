/** The shipped Web profile selects the unified RAGLite SQLite FTS5 backend; remote-only RAGFlow remains opt-in. */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { FiberState } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { withDefaultWeb, webGet, webRequest } from './default-web-process.ts'
import { knowledgeNamespace } from './fixtures/knowledge-bundle.ts'

async function prepareRagflow(root: string): Promise<void> {
  const profile = join(root, 'home', 'profiles', 'web')
  const name = 'avenlo-test-ragflow'
  const bundle = join(profile, 'node_modules', name)
  await mkdir(bundle, { recursive: true })
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: { [name]: `file:${bundle}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name] } },
  }))
  await writeFile(join(bundle, 'package.json'), JSON.stringify({
    name,
    version: '1.0.0',
    dependencies: { '@deepseek-ai/dsh-avenlo-knowledge': '*', '@deepseek-ai/dsh-client-ui-avenlo-knowledge': '*' },
    dsh: { bundle: { patch: 'cordis.patch.yml' } },
  }))
  await writeFile(join(bundle, 'cordis.patch.yml'), JSON.stringify([{
    insert: [
      { id: knowledgeNamespace, name: '@deepseek-ai/dsh-avenlo-knowledge/ragflow' },
      { id: 'ui-avenlo-knowledge', name: '@deepseek-ai/dsh-client-ui-avenlo-knowledge' },
    ],
  }]))
}

async function connectOwner(url: string, signal: AbortSignal) {
  const auth = await webGet(url, signal)
  const cookie = auth.headers['set-cookie']?.[0]?.split(';', 1)[0]
  if (cookie === undefined) throw new Error('Web did not issue the owner authentication cookie')

  const rpc = async <Value>(method: string, args: Record<string, unknown>): Promise<Value> => {
    const rpcId = randomUUID()
    const reply = await webRequest(new URL(`/api/${method}`, url), signal, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
    })
    expect(reply.status, reply.text).toBe(200)
    const envelope = JSON.parse(reply.text) as {
      type: 'server-response'
      rpcId: string
      result: { ok: true; value: Value } | { ok: false; error: { message: string } }
    }
    expect(envelope).toMatchObject({ type: 'server-response', rpcId })
    if (!envelope.result.ok) throw new Error(`${method}: ${envelope.result.error.message}`)
    return envelope.result.value
  }
  return Object.assign(rpc, { cookie, baseUrl: url })
}

const sourceName = 'workspace-source.md'
const sourcePath = `.avenlo/knowledge/${sourceName}`
const phrase = 'raglitefts5citation'
const source = `# Workspace source\n\n${phrase} remains in the immutable uploaded Markdown.\n`

it('loads the unified RAGLite SQLite FTS5 backend by default and preserves legacy index files', async (test) => {
  await withDefaultWeb(test, async ({ root, url, request }) => {
    const roster = await request('roster')
    const entries = roster.entries.filter(entry => /(?:^|:)avenlo-knowledge$/u.test(entry.id))
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ name: '@deepseek-ai/dsh-avenlo-knowledge/raglite', state: FiberState.ACTIVE })
    const names = ['avenlo-knowledge', 'avenlo-ragflow-knowledge', 'avenlo-codfish-knowledge', 'avenlo-raglite-knowledge']
    const active = roster.plugins.filter(plugin => Object.is(plugin.state, FiberState.ACTIVE) && names.includes(plugin.name ?? ''))
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({ name: 'avenlo-raglite-knowledge', owner: '@deepseek-ai/dsh-avenlo-knowledge/raglite' })

    const workspaceRoot = join(root, 'workspace')
    await mkdir(workspaceRoot)
    await writeFile(join(workspaceRoot, 'unmanaged.md'), `# Unmanaged\n\n${phrase} in workspace root must not auto-index.\n`)

    const owner = await connectOwner(url, test.signal)
    const { workspace } = await owner<{ workspace: { workspaceId: string } }>(
      'workspace/create', { request: { path: workspaceRoot } },
    )
    const canonical = await realpath(workspaceRoot)
    const workspaceHash = createHash('sha256').update(canonical).digest('hex').slice(0, 24)
    const legacyDir = join(root, 'home', 'avenlo', 'knowledge', workspaceHash)
    await mkdir(legacyDir, { recursive: true })

    const legacyJsonPath = join(legacyDir, 'index.json')
    const legacySqlitePath = join(legacyDir, 'index.sqlite')
    const legacyJson = Buffer.from(`${JSON.stringify({
      version: 1, workspaceRoot: canonical, workspaceHash, lastSyncedAt: null, files: {},
    })}\n`)
    await writeFile(legacyJsonPath, legacyJson)
    const legacy = new DatabaseSync(legacySqlitePath)
    try {
      legacy.exec("CREATE TABLE fixture_sentinel (note TEXT); INSERT INTO fixture_sentinel VALUES ('legacy bytes');")
    } finally {
      legacy.close()
    }
    const legacySqlite = await readFile(legacySqlitePath)
    const sorenPath = join(legacyDir, 'soren-v0.5.4.sqlite')
    const codfishPath = join(legacyDir, 'codfish-v1.2.6.sqlite')
    await writeFile(sorenPath, legacySqlite)
    await writeFile(codfishPath, legacySqlite)

    const upload = async (wsId: string, name: string, content: string, expected?: { sha256: string; revisionId: string }) => {
      const query = new URLSearchParams({ workspaceId: wsId, name })
      if (expected !== undefined) {
        query.set('expectedSha256', expected.sha256)
        query.set('expectedRevisionId', expected.revisionId)
      }
      const reply = await fetch(new URL(`/api/avenlo/knowledge/upload?${query.toString()}`, owner.baseUrl), {
        method: 'POST',
        headers: { cookie: owner.cookie, 'content-type': 'application/octet-stream' },
        body: Buffer.from(content, 'utf8'),
        signal: test.signal,
      })
      expect(reply.status).toBe(200)
      const body = await reply.json() as {
        ok: true
        value: { path: string; file: { sha256: string; revisionId: string; status: string } }
      }
      expect(body.ok).toBe(true)
      expect(body.value.file.status).toBe('indexed')
      return body.value.file
    }

    const uploaded = await upload(workspace.workspaceId, sourceName, source)
    const sourceSha = createHash('sha256').update(source).digest('hex')
    expect(uploaded.sha256).toBe(sourceSha)

    const search = await owner<{ hits: Array<{ path: string; sha256: string; revisionId: string; snippet: string }> }>(
      'avenloKnowledge/searchWorkspaceIndex', { workspaceId: workspace.workspaceId, query: phrase },
    )
    expect(search).toMatchObject({ workspaceRoot: canonical, autoSynced: false })
    expect(search.hits).toHaveLength(1)
    const [hit] = search.hits
    expect(hit).toMatchObject({ path: sourcePath, sha256: sourceSha, revisionId: uploaded.revisionId })
    expect(hit?.snippet).toContain(phrase)

    const originalReply = await fetch(
      new URL(`/api/avenlo/knowledge/original?${new URLSearchParams({
        workspaceId: workspace.workspaceId,
        path: sourcePath,
        sha256: sourceSha,
        revisionId: uploaded.revisionId,
      }).toString()}`, owner.baseUrl),
      { headers: { cookie: owner.cookie }, signal: test.signal },
    )
    expect(originalReply.status).toBe(200)
    expect(await originalReply.text()).toBe(source)

    const ragliteKey = createHash('sha256').update(JSON.stringify([workspace.workspaceId, canonical])).digest('hex')
    const db = new DatabaseSync(join(root, 'home', 'avenlo', 'raglite', ragliteKey, 'raglite-sqlite-v1.sqlite'), { readOnly: true })
    try {
      expect(db.prepare('SELECT COUNT(*) AS cnt FROM raglite_documents').get()?.cnt).toBe(1)
      expect(db.prepare('SELECT COUNT(*) AS cnt FROM raglite_chunks_fts').get()?.cnt).toBe(1)
    } finally {
      db.close()
    }

    const otherRoot = join(root, 'other-workspace')
    const otherSource = `# Another workspace\n\n${phrase} belongs to a different file.\n`
    await mkdir(otherRoot)
    const { workspace: otherWorkspace } = await owner<{ workspace: { workspaceId: string } }>(
      'workspace/create', { request: { path: otherRoot } },
    )
    await upload(otherWorkspace.workspaceId, sourceName, otherSource)
    const otherSearch = await owner<{ hits: readonly { sha256: string }[] }>(
      'avenloKnowledge/searchWorkspaceIndex', { workspaceId: otherWorkspace.workspaceId, query: phrase },
    )
    expect(otherSearch.hits).toHaveLength(1)
    expect(otherSearch.hits[0]?.sha256).toBe(createHash('sha256').update(otherSource).digest('hex'))

    await owner('avenloKnowledge/removeWorkspaceOriginal', {
      workspaceId: workspace.workspaceId,
      path: sourcePath,
      expectedSha256: sourceSha,
      expectedRevisionId: uploaded.revisionId,
    })
    const removedSearch = await owner<{ hits: readonly { sha256: string }[] }>(
      'avenloKnowledge/searchWorkspaceIndex', { workspaceId: workspace.workspaceId, query: phrase },
    )
    expect(removedSearch.hits).toEqual([])
    const revokedOriginal = await fetch(
      new URL(`/api/avenlo/knowledge/original?${new URLSearchParams({
        workspaceId: workspace.workspaceId,
        path: sourcePath,
        sha256: sourceSha,
        revisionId: uploaded.revisionId,
      }).toString()}`, owner.baseUrl),
      { headers: { cookie: owner.cookie }, signal: test.signal },
    )
    expect(revokedOriginal.status).toBe(404)
    expect(await readFile(legacyJsonPath)).toEqual(legacyJson)
    expect(await readFile(legacySqlitePath)).toEqual(legacySqlite)
    expect(await readFile(sorenPath)).toEqual(legacySqlite)
    expect(await readFile(codfishPath)).toEqual(legacySqlite)

    const settings = await owner<{ namespaces: readonly { ns: string; value: object }[] }>('settings/describe', {})
    expect(settings.namespaces.some(descriptor => descriptor.ns === 'avenlo-knowledge')).toBe(true)
  })
})

it('loads the explicit remote-only RAGFlow connector and does not index local sources without a connection', async (test) => {
  await withDefaultWeb(test, async ({ root, url, request }) => {
    const roster = await request('roster')
    const entries = roster.entries.filter(entry => /(?:^|:)avenlo-knowledge$/u.test(entry.id))
    expect(entries).toEqual([
      expect.objectContaining({ name: '@deepseek-ai/dsh-avenlo-knowledge/ragflow', state: FiberState.ACTIVE }),
    ])
    expect(roster.plugins.filter(plugin => plugin.name === 'avenlo-raglite-knowledge' && Object.is(plugin.state, FiberState.ACTIVE)))
      .toEqual([])
    const owner = await connectOwner(url, test.signal)
    const runtime = await owner<{ state: string; message?: string }>('avenloKnowledge/ragflowRuntimeStatus', {})
    expect(runtime).toEqual({
      state: 'unavailable',
      message: '内置 6 容器 Docker 编排已移除，请直接连接外部 RAGFlow 服务。',
    })
    const workspaceRoot = join(root, 'workspace')
    await mkdir(workspaceRoot)
    await writeFile(join(workspaceRoot, sourceName), source)
    const { workspace: { workspaceId } } = await owner<{ workspace: { workspaceId: string } }>(
      'workspace/create', { request: { path: workspaceRoot } },
    )
    const status = await owner<{ ragflow: { state: string }; indexedFileCount: number }>('avenloKnowledge/workspaceStatus', { workspaceId })
    expect(status.ragflow.state).toMatch(/^(?:unbound|unconfigured)$/u)
    expect(status.indexedFileCount).toBe(0)
    await expect(owner('avenloKnowledge/searchWorkspaceIndex', { workspaceId, query: phrase })).rejects.toThrow()
    const tree = await readdir(join(root, 'home'), { recursive: true })
    expect(tree.some(path => path.endsWith('raglite-sqlite-v1.sqlite') || path.endsWith('codfish-v1.2.6.sqlite'))).toBe(false)
  }, { prepare: prepareRagflow })
})
