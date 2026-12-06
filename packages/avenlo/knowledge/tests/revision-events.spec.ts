import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { KnowledgeRevisionChangedPayload } from '../src/events.ts'
import * as plugin from '../src/raglite.ts'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'
import type { KnowledgeUploadResult } from '../src/types.ts'
import { KNOWLEDGE_UPLOAD_PATH } from '../src/upload.ts'
import { buildTestPdf } from './fixtures.ts'

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

function ownerRemote(ctx: Context) {
  const sig = new AbortController().signal
  const principal: Principal = { kind: 'owner' }
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloKnowledge', method: 'listLibraries', args: {} },
    service: 'avenloKnowledgeUi',
    peer: { id: 'kb-events-peer' as PeerId, ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  return { remote: ctx.extend({ invocation }).avenloKnowledgeUi, sig }
}

it('emits sanitized avenlo/knowledge-revision-changed on library binding, import, replace, removal, and deletion', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-kb-rev-events-')))
  const homeDir = join(base, 'home')
  const wsDir = join(base, 'ws-alpha')
  await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(wsDir)])

  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    closeRagliteDatabases()
    vi.unstubAllEnvs()
    await rm(base, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', homeDir)

  const wsId = WorkspaceId('ws-alpha')
  const workspaces: Workspace[] = [{
    id: wsId,
    path: wsDir,
    title: 'Alpha Secret Workspace',
    createdAt: '',
    updatedAt: '',
    sessionIds: [SessionId('s-alpha')],
    async setTitle() {},
    async attachSession() {},
    async insertSessionBefore() {},
    async detachSession() {},
    async status() { return 'ok' },
  }]
  ctx.provide('workspaceRegistry', {
    list: () => workspaces,
    get: (id: WorkspaceId) => workspaces.find(ws => ws.id === id),
  } as Context['workspaceRegistry'])

  await ctx.plugin((scope) => {
    new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
  }).await()
  await ctx.plugin(plugin).await()

  const events: KnowledgeRevisionChangedPayload[] = []
  ctx.on('avenlo/knowledge-revision-changed', (payload) => {
    events.push(payload)
  })
  // External listener failure must never break committed knowledge mutations.
  ctx.on('avenlo/knowledge-revision-changed', () => {
    throw new Error('listener boom')
  })

  const { remote, sig } = ownerRemote(ctx)
  const shared = ctx.connection.createSharedFetchHandler('/api')
  const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })

  // 1. Create library
  const lib = await remote.createLibrary('Project Vault', sig)
  expect(events.at(-1)).toEqual({
    libraryId: lib.id,
    reason: 'library-created',
  })

  // 2. Attach library to workspace
  await remote.setWorkspaceLibraries(wsId, [lib.id], lib.id, sig)
  expect(events.at(-1)).toEqual({
    workspaceId: wsId,
    libraryId: lib.id,
    reason: 'workspace-libraries-updated',
  })

  // 3. Import document into workspace/library
  const pdfV1 = buildTestPdf(['CONFIDENTIAL-BODY-V1', 'Sensitive clause 101.'])
  const queryV1 = new URLSearchParams({ workspaceId: wsId, libraryId: lib.id, name: 'secret-contract.pdf' })
  const resV1 = await shared.fetch(new Request(`http://host${KNOWLEDGE_UPLOAD_PATH}?${queryV1.toString()}`, {
    method: 'POST',
    body: Uint8Array.from(pdfV1).buffer,
    headers: { 'content-type': 'application/octet-stream' },
  }), owner)
  const bodyV1 = await resV1.json() as KnowledgeUploadResult
  expect(bodyV1.ok).toBe(true)
  if (!bodyV1.ok || bodyV1.value.file === null || bodyV1.value.file.revisionId === undefined) {
    throw new Error('expected indexed upload receipt')
  }
  expect(events.at(-1)).toEqual({
    workspaceId: wsId,
    libraryId: lib.id,
    reason: 'document-imported',
  })

  // 4. Replace document revision
  const pdfV2 = buildTestPdf(['CONFIDENTIAL-BODY-V2', 'Updated sensitive clause 202.'])
  const queryV2 = new URLSearchParams({
    workspaceId: wsId,
    libraryId: lib.id,
    name: 'secret-contract.pdf',
    expectedSha256: sha256(pdfV1),
    expectedRevisionId: bodyV1.value.file.revisionId,
  })
  const resV2 = await shared.fetch(new Request(`http://host${KNOWLEDGE_UPLOAD_PATH}?${queryV2.toString()}`, {
    method: 'POST',
    body: Uint8Array.from(pdfV2).buffer,
    headers: { 'content-type': 'application/octet-stream' },
  }), owner)
  const bodyV2 = await resV2.json() as KnowledgeUploadResult
  expect(bodyV2.ok).toBe(true)
  if (!bodyV2.ok || bodyV2.value.file === null || bodyV2.value.file.revisionId === undefined) {
    throw new Error('expected indexed replacement receipt')
  }
  expect(events.at(-1)).toEqual({
    workspaceId: wsId,
    libraryId: lib.id,
    reason: 'document-replaced',
  })

  // 5. Remove (revoke) document
  await remote.removeLibraryOriginal(
    lib.id,
    bodyV2.value.path,
    sha256(pdfV2),
    bodyV2.value.file.revisionId,
    sig,
  )
  expect(events.at(-1)).toEqual({
    libraryId: lib.id,
    reason: 'document-removed',
  })

  // 6. Delete library
  await remote.deleteLibrary(lib.id, sig)
  expect(events.at(-1)).toEqual({
    libraryId: lib.id,
    reason: 'library-deleted',
  })

  // Verify strict payload sanitization across all emitted events
  const allowedKeys = new Set(['workspaceId', 'libraryId', 'reason'])
  for (const evt of events) {
    for (const key of Object.keys(evt)) {
      expect(allowedKeys.has(key)).toBe(true)
    }
    const serialized = JSON.stringify(evt)
    expect(serialized).not.toContain('secret-contract')
    expect(serialized).not.toContain('CONFIDENTIAL-BODY')
    expect(serialized).not.toContain(wsDir)
    expect(serialized).not.toContain('Project Vault')
  }
})
