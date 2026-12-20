import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as knowledgePlugin from '../src/raglite.ts'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'
import { buildTestPdf } from './fixtures.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'test-knowledge-guest': { readonly kind: 'test-knowledge-guest' }
  }
}

const uploadUrl = 'http://host/api/avenlo/knowledge/upload'
const originalUrl = 'http://host/api/avenlo/knowledge/original'

async function harness(config: Schemastery.TypeS<typeof knowledgePlugin.Config> = {}) {
  const temporary = await mkdtemp(join(tmpdir(), 'avenlo-kb-upload-'))
  const root = await realpath(temporary)
  const dshHome = join(root, 'dsh-home')
  const workspace = join(root, 'workspace')
  const other = join(root, 'other')
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    closeRagliteDatabases()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', dshHome)
  await Promise.all([mkdir(dshHome), mkdir(workspace), mkdir(other)])
  const workspaces = new Map([['a', workspace], ['b', other]])
  const toWorkspace = (id: string, path: string): Workspace => ({
    id: WorkspaceId(id), path, title: id, createdAt: '', updatedAt: '', sessionIds: [],
    async setTitle() {}, async attachSession() {}, async insertSessionBefore() {}, async detachSession() {},
    async status() { return 'ok' },
  })
  ctx.provide('workspaceRegistry', {
    list: () => [...workspaces].map(([id, path]) => toWorkspace(id, path)),
    get: (id: WorkspaceId): Workspace | undefined => {
      const path = workspaces.get(id)
      return path === undefined ? undefined : toWorkspace(id, path)
    },
  } as Context['workspaceRegistry'])
  const provider = ctx.plugin((scope) => {
    // In-process dispatch receives a Peer directly and never consults BrowserAuth.
    new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
  })
  await provider.await()
  const knowledge = await ctx.plugin(knowledgePlugin, config)
  const shared = ctx.connection.createSharedFetchHandler('/api')
  const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const guest = ctx.connection.createPeer({ principal: { kind: 'test-knowledge-guest' } })
  const remote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi
  const upload = (name: string, body: BodyInit, workspaceId = 'a', peer = owner, signal?: AbortSignal) => {
    const query = new URLSearchParams({ workspaceId, name })
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/octet-stream' },
      ...(signal === undefined ? {} : { signal }),
    }
    return shared.fetch(new Request(`${uploadUrl}?${query.toString()}`, init), peer)
  }
  const openOriginal = (workspaceId: string, path: string, sha256: string, revisionId?: string) => {
    const query = new URLSearchParams({
      workspaceId,
      path,
      sha256,
      ...(revisionId === undefined ? {} : { revisionId }),
    })
    return shared.fetch(new Request(`${originalUrl}?${query.toString()}`), owner)
  }
  return { root, dshHome, workspace, other, workspaces, knowledge, shared, upload, openOriginal, remote, guest }
}

it('publishes the original PDF and a searchable page into the selected workspace library and keeps isolated libraries separate', async () => {
  const { other, knowledge, shared, upload, openOriginal, remote } = await harness()
  const original = buildTestPdf(['Amber orchard procedure', 'Approval code is LAKE-775.'])
  const sha = createHash('sha256').update(original).digest('hex')
  const path = '.avenlo/knowledge/审批手册.pdf'
  const response = await upload('审批手册.pdf', new Blob([Uint8Array.from(original).buffer]))
  expect(response.status).toBe(200)
  expect(shared.requestBodyMode({ method: 'POST', url: new URL(uploadUrl) })).toBe('streaming')
  const payload = await response.json() as {
    ok: boolean
    value?: { path: string; size: number; file: { revisionId: string; status: string } }
  }
  expect(payload).toMatchObject({
    ok: true, value: { path, size: original.byteLength, file: { path, format: 'pdf', status: 'indexed' } },
  })
  const stored = await openOriginal('a', path, sha, payload.value?.file.revisionId)
  expect(stored.status).toBe(200)
  expect(new Uint8Array(await stored.arrayBuffer())).toEqual(Uint8Array.from(original))

  await remote.setWorkspaceLibraries('b', [], null, AbortSignal.timeout(10_000))
  const hitsA = await remote.searchWorkspaceIndex('a', 'LAKE-775', undefined, AbortSignal.timeout(10_000))
  expect(hitsA.hits[0]).toMatchObject({ path, page: 2, sha256: sha })
  const hitsB = await remote.searchWorkspaceIndex('b', 'LAKE-775', undefined, AbortSignal.timeout(10_000))
  expect(hitsB.hits).toEqual([])
  expect(await readdir(other)).toEqual([])

  await knowledge.dispose()
  expect((await upload('new.txt', 'new')).status).toBe(404)
})

it('sends only authorized workspace uploads to the fixed Bailian endpoint', async () => {
  const { upload } = await harness({
    embeddingMode: 'bailian',
    bailianEmbedding: { region: 'beijing', model: 'text-embedding-v4', workspaceIds: ['a'] },
  })
  vi.stubEnv('DASHSCOPE_API_KEY', 'synthetic-dashscope')
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  onTestFinished(() => { vi.unstubAllGlobals() })
  const local = await upload('unapproved.md', 'local only', 'b')
  expect(await local.json()).toMatchObject({ ok: true, value: { file: { status: 'indexed' } } })
  expect(fetch).not.toHaveBeenCalled()
  const cloud = await upload('authorized.md', 'approved data', 'a')
  expect(await cloud.json()).toMatchObject({ ok: true, value: { file: { status: 'indexed' }, bailianEmbeddingFailed: true } })
  expect(fetch).toHaveBeenCalledExactlyOnceWith('https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings', expect.objectContaining({
    headers: { Authorization: 'Bearer synthetic-dashscope', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'text-embedding-v4', input: ['approved data'], dimensions: 1024, encoding_format: 'float' }),
  }))
})

it('denies other Peers, unknown workspaces and unsafe, unsupported, empty or oversized files before publication', async () => {
  const { workspace, other, upload, guest } = await harness({ maxFileBytes: 1_024 })
  expect((await upload('guest.md', 'guest', 'a', guest)).status).toBe(403)
  const denied = await upload('other.md', 'unknown', other)
  expect(await denied.json()).toMatchObject({ ok: false, error: { code: 'knowledge/workspace-unavailable' } })
  for (const [name, body, code] of [
    ['../escape.txt', 'outside', 'invalid-name'],
    ['nested\\escape.txt', 'outside', 'invalid-name'],
    ['CON.txt', 'device', 'invalid-name'],
    ['bad.exe', 'unsupported', 'unsupported-format'],
    ['empty.txt', '', 'empty-file'],
    ['big.txt', 'x'.repeat(1_025), 'file-too-large'],
  ] as const) {
    const response = await upload(name, body)
    expect(await response.json()).toMatchObject({ ok: false, error: { code: `knowledge/${code}` } })
  }
  expect(await readdir(workspace)).toEqual([])
  expect(await readdir(other)).toEqual([])
})

it('permits concurrent retries of the same bytes and preserves the existing original on a conflict', async () => {
  const { upload, remote } = await harness()
  const path = '.avenlo/knowledge/runbook.txt'
  const sha = createHash('sha256').update('original').digest('hex')
  const inputs = await Promise.all([upload('runbook.txt', 'original'), upload('runbook.txt', 'original')])
  for (const response of inputs) {
    expect(await response.json()).toMatchObject({ ok: true, value: { path, file: { status: 'indexed' } } })
  }
  const conflict = await upload('runbook.txt', 'changed')
  expect(await conflict.json()).toMatchObject({ ok: false, error: { code: 'knowledge/name-conflict' } })
  const found = await remote.searchWorkspaceIndex('a', 'original', undefined, AbortSignal.timeout(10_000))
  expect(found.hits[0]).toMatchObject({ path, sha256: sha })
})

it('rejects a redirected storage directory inside the workspace without writing to it', async () => {
  const { workspace, other, dshHome, upload } = await harness()
  const inside = join(workspace, '.avenlo-redirect')
  await symlink(dshHome, inside, process.platform === 'win32' ? 'junction' : 'dir')
  expect((await upload('escape.txt', 'must stay outside workspace')).status).toBe(200)
  // Now test a storage target symlink inside workspace directly via RagliteWorkspaceStore construction guard.
  const { createNodeRagliteEngine, RagliteWorkspaceStore } = await import('../src/raglite/store.ts')
  expect(() => new RagliteWorkspaceStore(
    workspace,
    'h'.repeat(24),
    inside,
    createNodeRagliteEngine(inside),
    { workspaceId: 'a' },
  )).toThrow()
  expect(await readdir(other)).toEqual([])
})

it('enforces maxIndexedFiles limit and permits retry after removal', async () => {
  const { upload, remote } = await harness({ maxIndexedFiles: 1 })
  const occupied = await upload('a.txt', 'first file')
  const firstJson = await occupied.json() as { ok: boolean; value?: { file: { sha256: string; revisionId: string } } }
  expect(firstJson).toMatchObject({ ok: true, value: { file: { status: 'indexed' } } })

  const full = await upload('b.txt', 'next file')
  expect(await full.json()).toMatchObject({ ok: false, error: { code: 'knowledge/upload-failed' } })

  await remote.removeWorkspaceOriginal(
    'a',
    '.avenlo/knowledge/a.txt',
    firstJson.value!.file.sha256,
    firstJson.value!.file.revisionId,
    AbortSignal.timeout(10_000),
  )
  const retry = await upload('b.txt', 'next file')
  expect(await retry.json()).toMatchObject({ ok: true, value: { path: '.avenlo/knowledge/b.txt', file: { status: 'indexed' } } })
})

it('keeps a whitespace-only Markdown original and reports that it has no searchable text', async () => {
  const { upload, remote } = await harness()
  const original = '  \n\t\n'
  const path = '.avenlo/knowledge/blank.md'
  const response = await upload('blank.md', original)
  const diagnostic = { path, status: 'error', chunkCount: 0, diagnostic: '资料中没有可检索正文。' }
  expect(await response.json()).toMatchObject({ ok: true, value: { path, size: 5, file: diagnostic } })
  expect((await remote.workspaceFiles('a', 0, 100, AbortSignal.timeout(10_000))).items)
    .toEqual([expect.objectContaining(diagnostic)])
  expect((await remote.workspaceStatus('a', AbortSignal.timeout(10_000))).indexedFileCount).toBe(0)
  expect((await remote.searchWorkspaceIndex('a', 'blank', undefined, AbortSignal.timeout(10_000))).hits).toEqual([])
})

it('rechecks workspace membership after consuming the upload body', async () => {
  const { workspaces, upload, remote } = await harness()
  const body = new ReadableStream<Uint8Array>({
    pull(stream) {
      stream.enqueue(new TextEncoder().encode('finished original'))
      workspaces.delete('a')
      stream.close()
    },
  }, { highWaterMark: 0 })
  const response = await upload('no-longer-registered.txt', body)
  expect(await response.json()).toMatchObject({ ok: false, error: { code: 'knowledge/workspace-unavailable' } })
  expect((await remote.listLibraries(AbortSignal.timeout(10_000))).every(lib => lib.indexedFileCount === 0)).toBe(true)
})

it('cleans an incomplete body when the caller cancels before publishing', async () => {
  const { upload, remote } = await harness()
  const controller = new AbortController()
  let readPartial!: () => void
  const received = new Promise<void>((resolve) => { readPartial = resolve })
  const body = new ReadableStream<Uint8Array>({
    pull(stream) {
      stream.enqueue(new TextEncoder().encode('partial bytes'))
      readPartial()
      return new Promise<void>(() => {})
    },
  }, { highWaterMark: 0 })
  const response = upload('partial.txt', body, 'a', undefined, controller.signal)
  await received
  controller.abort(new Error('upload cancelled'))
  expect(await (await response).json()).toMatchObject({ ok: false, error: { code: 'knowledge/upload-cancelled' } })
  expect((await remote.listLibraries(AbortSignal.timeout(10_000))).every(lib => lib.indexedFileCount === 0)).toBe(true)
})
