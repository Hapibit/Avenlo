import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { MemoryHost } from '../src/approval.ts'
import { MemoryUiRemote } from '../src/remote.ts'
import type { MemoryDraft } from '../src/types.ts'
import { corruptCoreDbFile, readCoreMemoryDoc, seedRawCoreMemoryDocument, seedRawCoreMemoryRow } from './core-sqlite-test-helpers.ts'

const disposers: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const dispose of disposers.splice(0).reverse()) await dispose() })

type LedgerJson = {
  records: Record<string, unknown>[]
  drafts: Record<string, unknown>[]
  evolutions: Record<string, unknown>[]
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-memory-ledger-'))
  disposers.push(async () => {
    closeRuntimeDb(directory)
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-memory-ledger-')) throw new Error('unexpected cleanup path')
    await rm(directory, { recursive: true, force: true })
  })
  const ctx = new Context()
  disposers.push(() => ctx.fiber.dispose())
  const lifetime = new AbortController()
  const store = await MemoryStore.open(directory)
  const host = new MemoryHost(store, async () => { throw new Error('ledger verification must not require an Agent question card') })
  const bareRemote = new MemoryUiRemote(ctx, store, host, lifetime.signal)
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloMemory', method: 'verifyLedger', args: {} }, service: 'avenloMemoryUi',
    peer: { id: 'ledger-owner-fixture' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
    signal: new AbortController().signal,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  const remote = ctx.extend({ invocation }).avenloMemoryUi
  return { remote, bareRemote, store, directory, ctx, lifetime }
}

const signal = () => new AbortController().signal
const source = { sessionId: SessionId('ledger-source'), seqs: [1], detail: '用户在原会话中的表述', nature: 'reported' as const }

async function approve(store: MemoryStore, text: string): Promise<MemoryDraft> {
  const draft = await store.propose({ category: 'user_fact', text, source })
  await store.completeReview(store.createReview(draft.id), { approve: [draft.id], reject: [] })
  return draft
}

async function replace(store: MemoryStore, id: MemoryDraft['id'], text: string): Promise<void> {
  const draft = await store.propose({ category: 'user_fact', text, source, replaces: id })
  await store.completeReview(store.createReview(draft.id), { approve: [draft.id], reject: [] })
}

function editDocument(directory: string, change: (document: LedgerJson) => void): void {
  const existing = readCoreMemoryDoc(directory).memories
  const document: LedgerJson = {
    records: existing.records.map(row => ({ ...row })),
    drafts: existing.drafts.map(row => ({ ...row })),
    evolutions: existing.evolutions.map(row => ({ ...row })),
  }
  change(document)
  seedRawCoreMemoryDocument(directory, {
    cautious: existing.cautious,
    records: document.records,
    drafts: document.drafts,
    approvals: existing.approvals.map(row => ({ ...row })),
    evolutions: document.evolutions,
  })
}

it('reports a healthy ledger and leaves the database untouched', async () => {
  const { store, directory } = await fixture()
  const old = await approve(store, '用户住在上海')
  await store.propose({ category: 'user_fact', text: '尚未批准的事实', source })
  await replace(store, old.id, '用户现住南京')
  const before = readCoreMemoryDoc(directory).memories
  await expect(store.verifyLedger()).resolves.toEqual({ ok: true, records: 2, drafts: 1, evolutions: 1, issues: [] })
  expect(readCoreMemoryDoc(directory).memories).toEqual(before)
})

it('keeps a legitimate undo and forget ledger clean', async () => {
  const { store } = await fixture()
  const view = { sessionId: SessionId('ledger-source') }
  const old = await approve(store, '用户住在上海')
  await replace(store, old.id, '用户现住南京')
  const evolution = store.evolutions(view).find(entry => entry.kind === 'replace')!
  await store.undo(evolution.id, view)
  const current = store.listApproved(view)[0]!
  await store.forget(current.id, undefined, undefined, view)
  const report = await store.verifyLedger()
  expect(report.ok).toBe(true)
  expect(report.evolutions).toBe(2)
  expect(report.issues).toEqual([])
})

it('reports duplicate evolution identities', async () => {
  const { store, directory } = await fixture()
  const old = await approve(store, '用户住在上海')
  await replace(store, old.id, '用户现住南京')
  const existing = readCoreMemoryDoc(directory).memories
  seedRawCoreMemoryRow(directory, 'memory_evolutions', 'dup-evo-row', JSON.stringify(existing.evolutions[0]!))
  const report = await store.verifyLedger()
  expect(report.ok).toBe(false)
  expect(report.evolutions).toBe(2)
  expect(report.issues.some(issue => issue.includes('演化') && issue.includes('重复'))).toBe(true)
})

it('reports duplicate record identities through the parse failure report', async () => {
  const { store, directory } = await fixture()
  await approve(store, '用户住在上海')
  const existing = readCoreMemoryDoc(directory).memories
  seedRawCoreMemoryRow(directory, 'memories', 'dup-rec-row', JSON.stringify(existing.records[0]!))
  const report = await store.verifyLedger()
  expect(report).toMatchObject({ ok: false, records: 0, drafts: 0, evolutions: 0 })
  expect(report.issues).toHaveLength(1)
  expect(report.issues[0]).toMatch(/duplicate|重复/)
})

it('reports evolution references that no record can satisfy', async () => {
  const { store, directory } = await fixture()
  const old = await approve(store, '用户住在上海')
  await replace(store, old.id, '用户现住南京')
  editDocument(directory, (document) => {
    const evolution = document.evolutions[0] as { oldIds: string[]; newIds: string[]; guards: Record<string, unknown>[] }
    evolution.oldIds.push('missing-old')
    evolution.newIds.push('missing-new')
    evolution.guards.push({ ...document.records[0]!, id: 'missing-guard' })
  })
  const report = await store.verifyLedger()
  expect(report.ok).toBe(false)
  const issues = report.issues.join('\n')
  expect(issues).toContain('oldIds 引用了不存在的记录：missing-old')
  expect(issues).toContain('newIds 引用了不存在的记录：missing-new')
  expect(issues).toContain('guards 引用了不存在的记录：missing-guard')
})

it('reports undoOf pointing at a missing evolution', async () => {
  const { store, directory } = await fixture()
  const old = await approve(store, '用户住在上海')
  await replace(store, old.id, '用户现住南京')
  editDocument(directory, (document) => { (document.evolutions[0] as { undoOf?: string }).undoOf = 'missing-evolution' })
  const report = await store.verifyLedger()
  expect(report.ok).toBe(false)
  expect(report.issues.some(issue => issue.includes('undoOf') && issue.includes('missing-evolution'))).toBe(true)
})

it('reports active records that still carry invalidation markers', async () => {
  const { store, directory } = await fixture()
  await approve(store, '用户住在上海')
  editDocument(directory, (document) => {
    const record = document.records[0] as { supersededBy?: string; invalidatedBy?: string }
    record.supersededBy = 'ghost-version'
    record.invalidatedBy = 'ghost-version'
  })
  const report = await store.verifyLedger()
  expect(report.ok).toBe(false)
  expect(report.issues).toHaveLength(2)
  expect(report.issues.join('\n')).toContain('supersededBy 标记：ghost-version')
  expect(report.issues.join('\n')).toContain('invalidatedBy 标记：ghost-version')
})

it('returns a failure report for a corrupted file instead of throwing', async () => {
  const { store, directory } = await fixture()
  store.close()
  await corruptCoreDbFile(directory, '{broken')
  const report = await store.verifyLedger()
  expect(report).toMatchObject({ ok: false, records: 0, drafts: 0, evolutions: 0 })
  expect(report.issues).toHaveLength(1)
  expect(report.issues[0]).toContain('记忆账本读取或解析失败')
  expect(report.issues[0]).not.toContain('{broken')
})

it('propagates cancellation rather than reporting it as a corrupted ledger', async () => {
  const { store } = await fixture()
  const control = new AbortController()
  control.abort(new Error('cancelled'))
  await expect(store.verifyLedger(control.signal)).rejects.toThrow('cancelled')
})

it('lets the owner verify the ledger without any Agent', async () => {
  const { remote, store } = await fixture()
  await approve(store, '用户住在上海')
  await expect(remote.verifyLedger(signal())).resolves.toEqual({ ok: true, records: 1, drafts: 0, evolutions: 0, issues: [] })
})

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap { 'memory-ledger-guest': { readonly kind: 'memory-ledger-guest' } }
}

it('refuses non-owner ledger verification', async () => {
  const { remote, bareRemote, store, ctx } = await fixture()
  await approve(store, '用户住在上海')
  await expect(bareRemote.verifyLedger(signal())).rejects.toThrow(/拥有者/)
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloMemory', method: 'verifyLedger', args: {} }, service: 'avenloMemoryUi',
    peer: { id: 'ledger-guest' as PeerId, ctx, principal: { kind: 'memory-ledger-guest' }, interactions: 'none', signal: signal(), dispose: async () => {} },
    signal: signal(),
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  const untrusted = ctx.extend({ invocation }).avenloMemoryUi
  await expect(untrusted.verifyLedger(signal())).rejects.toThrow(/owner|拥有者/)
  await expect(remote.verifyLedger(signal())).resolves.toMatchObject({ ok: true, records: 1 })
})
