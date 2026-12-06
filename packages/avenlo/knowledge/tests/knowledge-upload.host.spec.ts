import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import { expect, it, onTestFinished, vi } from 'vitest'
import { publishKnowledgeSnapshot } from '../src/codfish/index.ts'
import { WorkspaceKnowledgeManager } from '../src/index.ts'
import * as knowledgePlugin from '../src/codfish.ts'
import { buildTestPdf } from './fixtures.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'test-knowledge-guest': { readonly kind: 'test-knowledge-guest' }
  }
}

const uploadUrl = 'http://host/api/avenlo/knowledge/upload'

async function harness(config: Schemastery.TypeS<typeof knowledgePlugin.Config> = {}) {
  const temporary = await mkdtemp(join(tmpdir(), 'avenlo-kb-upload-'))
  const root = await realpath(temporary)
  const workspace = join(root, 'workspace')
  const other = join(root, 'other')
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', join(root, 'dsh-home'))
  await Promise.all([mkdir(workspace), mkdir(other)])
  const workspaces = new Map([['a', workspace], ['b', other]])
  ctx.provide('workspaceRegistry', {
    get: (id: WorkspaceId): Pick<Workspace, 'path'> | undefined => {
      const path = workspaces.get(id)
      return path === undefined ? undefined : { path }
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
  const upload = (name: string, body: BodyInit, workspaceId = 'a', peer = owner, signal?: AbortSignal) => {
    const query = new URLSearchParams({ workspaceId, name })
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/octet-stream' },
      ...(signal === undefined ? {} : { signal }),
    }
    return shared.fetch(new Request(`${uploadUrl}?${query.toString()}`, init), peer)
  }
  return { workspace, other, workspaces, knowledge, shared, upload, guest }
}

it('publishes the original PDF and a searchable page into only the selected registered workspace', async () => {
  const { workspace, other, knowledge, shared, upload } = await harness()
  const original = buildTestPdf(['Amber orchard procedure', 'Approval code is LAKE-775.'])
  const path = '.avenlo/knowledge/审批手册.pdf'
  const response = await upload('审批手册.pdf', new Blob([Uint8Array.from(original).buffer]))
  expect(response.status).toBe(200)
  expect(shared.requestBodyMode({ method: 'POST', url: new URL(uploadUrl) })).toBe('streaming')
  expect(await response.json()).toMatchObject({
    ok: true, value: { path, size: original.byteLength, file: { path, format: 'pdf', status: 'indexed' } },
  })
  expect(await readFile(join(workspace, path))).toEqual(Buffer.from(original))
  const manager = new WorkspaceKnowledgeManager()
  const store = await manager.forWorkspacePath(workspace)
  expect((await store.search('LAKE-775')).hits[0]).toMatchObject({
    path, page: 2, sha256: createHash('sha256').update(original).digest('hex'),
  })
  expect((await store.read(path, { page: 2 })).content).toContain('LAKE-775')
  expect((await (await manager.forWorkspacePath(other)).search('LAKE-775')).hits).toEqual([])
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
  const uploadDir = join(workspace, '.avenlo', 'knowledge')
  if ((await readdir(workspace)).includes('.avenlo')) expect(await readdir(uploadDir)).toEqual([])
  expect(await readdir(other)).toEqual([])
})

it('permits concurrent retries of the same bytes and preserves the existing original on a conflict', async () => {
  const { workspace, upload } = await harness()
  const path = '.avenlo/knowledge/runbook.txt'
  const inputs = await Promise.all([upload('runbook.txt', 'original'), upload('runbook.txt', 'original')])
  for (const response of inputs) {
    expect(await response.json()).toMatchObject({ ok: true, value: { path, file: { status: 'indexed' } } })
  }
  const conflict = await upload('runbook.txt', 'changed')
  expect(await conflict.json()).toMatchObject({ ok: false, error: { code: 'knowledge/name-conflict' } })
  expect(await readFile(join(workspace, path), 'utf8')).toBe('original')
  expect(await readdir(join(workspace, '.avenlo', 'knowledge'))).toEqual(['runbook.txt'])
})

it('rejects a redirected storage directory without writing to its target', async () => {
  const { workspace, other, upload } = await harness()
  await symlink(other, join(workspace, '.avenlo'), process.platform === 'win32' ? 'junction' : 'dir')
  const response = await upload('escape.txt', 'must stay inside workspace')
  expect(await response.json()).toMatchObject({ ok: false, error: { code: 'knowledge/workspace-unavailable' } })
  expect(await readdir(other)).toEqual([])
})

it('keeps the saved original when the configured index is full and permits an identical retry', async () => {
  const { workspace, upload } = await harness({ maxIndexedFiles: 1 })
  const occupied = await upload('a.txt', 'first file')
  expect(await occupied.json()).toMatchObject({ ok: true, value: { file: { status: 'indexed' } } })
  const name = 'b.txt'
  const path = '.avenlo/knowledge/b.txt'
  const original = 'next file'
  const full = await upload(name, original)
  expect(await full.json()).toEqual({ ok: true, value: { path, size: 9, file: null } })
  expect(await readFile(join(workspace, path), 'utf8')).toBe(original)
  await rm(join(workspace, '.avenlo', 'knowledge', 'a.txt'))
  const store = await new WorkspaceKnowledgeManager().forWorkspacePath(workspace)
  await store.sync()
  expect((await store.search('next file')).hits[0]).toMatchObject({ path })
  const retry = await upload(name, original)
  expect(await retry.json()).toMatchObject({ ok: true, value: { path, file: { status: 'indexed' } } })
})

it('keeps a whitespace-only Markdown original and reports that it has no searchable text', async () => {
  const { workspace, upload } = await harness()
  const original = '  \n\t\n'
  const path = '.avenlo/knowledge/blank.md'
  const response = await upload('blank.md', original)
  const diagnostic = { path, status: 'error', chunkCount: 0, diagnostic: '文件没有可检索正文。' }
  expect(await response.json()).toMatchObject({ ok: true, value: { path, size: 5, file: diagnostic } })
  expect(await readFile(join(workspace, path), 'utf8')).toBe(original)
  const store = await new WorkspaceKnowledgeManager().forWorkspacePath(workspace)
  expect((await store.files(0, 100)).items).toEqual([expect.objectContaining(diagnostic)])
  expect((await store.status()).indexedFileCount).toBe(0)
  expect((await store.search('blank')).hits).toEqual([])
})

it('repairs a previous indexed-but-empty source when the same upload is retried', async () => {
  const { workspace, upload } = await harness()
  const original = '  \n\t\n'
  const path = '.avenlo/knowledge/old-blank.md'
  await mkdir(join(workspace, '.avenlo', 'knowledge'), { recursive: true })
  await writeFile(join(workspace, path), original)
  const info = await stat(join(workspace, path))
  const store = await new WorkspaceKnowledgeManager().forWorkspacePath(workspace)
  await mkdir(dirname(store.indexFilePath), { recursive: true })
  await publishKnowledgeSnapshot(store.indexFilePath, {
    version: 1,
    workspaceRoot: store.workspaceRoot,
    workspaceHash: store.workspaceHash,
    lastSyncedAt: new Date().toISOString(),
    files: { [path]: {
      relativePath: path, format: 'text', size: info.size, mtimeMs: info.mtimeMs,
      sha256: createHash('sha256').update(original).digest('hex'), status: 'indexed', chunks: [],
    } },
  }, [], new Map(), async () => {}, null)
  const retry = await upload('old-blank.md', original)
  expect(await retry.json()).toMatchObject({ ok: true, value: { path, file: { status: 'error' } } })
  expect((await store.sync()).updated).toEqual([])
  expect(await readFile(join(workspace, path), 'utf8')).toBe(original)
})

it('rechecks workspace membership after consuming the upload body', async () => {
  const { workspace, workspaces, upload } = await harness()
  const body = new ReadableStream<Uint8Array>({
    pull(stream) {
      stream.enqueue(new TextEncoder().encode('finished original'))
      workspaces.delete('a')
      stream.close()
    },
  }, { highWaterMark: 0 })
  const response = await upload('no-longer-registered.txt', body)
  expect(await response.json()).toMatchObject({ ok: false, error: { code: 'knowledge/workspace-unavailable' } })
  expect(await readdir(join(workspace, '.avenlo', 'knowledge'))).toEqual([])
})

it('cleans an incomplete body when the caller cancels before publishing', async () => {
  const { workspace, upload } = await harness()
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
  // A missing route responds instead of pulling the stream, so the red test fails promptly.
  const early = await Promise.race([received.then(() => undefined), response])
  expect(early).toBeUndefined()
  controller.abort()
  expect(await (await response).json()).toMatchObject({ ok: false, error: { code: 'knowledge/upload-cancelled' } })
  expect(await readdir(join(workspace, '.avenlo', 'knowledge'))).toEqual([])
})
