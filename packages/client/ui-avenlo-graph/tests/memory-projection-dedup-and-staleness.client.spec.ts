// @vitest-environment jsdom
import {
  applyMemoryGraphLayout as applySharedLayout,
  prepareMemoryGraphProjection as prepareSharedProjection,
  resolveMemoryTrustCertainty as resolveSharedCertainty,
} from '@deepseek-ai/dsh-avenlo-graph/memory-projection'
import { describe, expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import {
  buildMemoryGraphDocument,
  isMemoryRecordStale,
  normalizeMemoryRecordsToDtos,
} from '../src/client/memory-graph-queue.ts'
import {
  applyMemoryGraphLayout,
  prepareMemoryGraphProjection,
  resolveMemoryTrustCertainty,
} from '../src/client/memory-projection-client.ts'

describe('Client memory projection deduplication, CaMeL trust certainty, and non-stale mastery semantics', () => {
  it('treats mastered and resolved records as fresh (never stale) while detecting genuine staleness indicators', () => {
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z')
    const rawRecords = [
      {
        id: 'mem-mastered',
        text: 'Dynamic programming state transition invariant mastered via two spaced reviews',
        scene: 'Study',
        topic: 'Algorithms',
        trustTier: 'T0_OWNER',
        mastery: 'mastered',
        status: 'active',
        validTo: '2027-06-01T00:00:00.000Z',
        expiresAt: '2027-06-01T00:00:00.000Z',
      },
      {
        id: 'mem-resolved',
        text: 'Resolved race condition in WebSocket reconnect backoff',
        scene: 'Project',
        topic: 'Networking',
        trustTier: 'T1_CONFIRMED',
        mastery: 'resolved',
        status: 'active',
      },
      {
        id: 'mem-stale-suspect',
        text: 'Old port 3001 dev config before gateway migration',
        scene: 'Project',
        topic: 'Config',
        trustTier: 'T1_CONFIRMED',
        mastery: 'mastered',
        status: 'stale_suspect',
      },
      {
        id: 'mem-needs-reverify',
        text: 'Anchored file changed significantly since last commit',
        scene: 'Project',
        topic: 'Config',
        trustTier: 'T0_OWNER',
        status: 'needs_reverify',
      },
      {
        id: 'mem-superseded',
        text: 'Legacy polling sync interval',
        scene: 'Project',
        topic: 'Sync',
        trustTier: 'T1_CONFIRMED',
        status: 'superseded',
      },
      {
        id: 'mem-valid-to-past',
        text: 'Bitemporal fact closed by validTo timestamp',
        scene: 'Project',
        topic: 'History',
        trustTier: 'T0_OWNER',
        status: 'active',
        validTo: '2026-12-19T23:59:59.000Z',
      },
      {
        id: 'mem-expires-past',
        text: 'Short-term note past expiresAt',
        scene: 'Daily',
        trustTier: 'T2_CONSOLIDATED',
        status: 'active',
        expiresAt: '2026-12-20T11:59:59.000Z',
      },
    ]

    expect(isMemoryRecordStale(rawRecords[0] ?? {}, nowMs)).toBe(false)
    expect(isMemoryRecordStale(rawRecords[1] ?? {}, nowMs)).toBe(false)
    expect(isMemoryRecordStale(rawRecords[2] ?? {}, nowMs)).toBe(true)
    expect(isMemoryRecordStale(rawRecords[3] ?? {}, nowMs)).toBe(true)
    expect(isMemoryRecordStale(rawRecords[4] ?? {}, nowMs)).toBe(true)
    expect(isMemoryRecordStale(rawRecords[5] ?? {}, nowMs)).toBe(true)
    expect(isMemoryRecordStale(rawRecords[6] ?? {}, nowMs)).toBe(true)
    expect(isMemoryRecordStale({ status: 'expired' }, nowMs)).toBe(true)
    expect(isMemoryRecordStale({ status: 'deleted' }, nowMs)).toBe(true)
    expect(isMemoryRecordStale({ status: 'DELETED', trustTier: 'T0_OWNER' }, nowMs)).toBe(true)
    expect(isMemoryRecordStale({ status: 'active', supersededAt: '2026-12-19T18:00:00.000Z' }, nowMs)).toBe(true)
    expect(isMemoryRecordStale({ status: 'active', supersededAt: '   ' }, nowMs)).toBe(false)
    expect(isMemoryRecordStale({ status: 'active', supersededAt: null }, nowMs)).toBe(false)
    expect(isMemoryRecordStale({ mastery: 'mastered', stale: false, status: 'superseded' }, nowMs)).toBe(false)

    const dtos = normalizeMemoryRecordsToDtos(rawRecords, nowMs)
    const dtoById = new Map(dtos.map(dto => [dto.id, dto]))
    expect(dtoById.get('mem-mastered')?.stale).toBeUndefined()
    expect(dtoById.get('mem-resolved')?.stale).toBeUndefined()
    expect(dtoById.get('mem-stale-suspect')?.stale).toBe(true)
    expect(dtoById.get('mem-needs-reverify')?.stale).toBe(true)
    expect(dtoById.get('mem-superseded')?.stale).toBe(true)
    expect(dtoById.get('mem-valid-to-past')?.stale).toBe(true)
    expect(dtoById.get('mem-expires-past')?.stale).toBe(true)

    const graph = buildMemoryGraphDocument(dtos, { name: 'Mastery vs Staleness' })
    const nodeById = new Map(graph.nodes.map(node => [node.id, node]))
    expect(nodeById.get('mem-mastered')?.certainty).toBe('verified')
    expect(nodeById.get('mem-mastered')?.extra?.memoryMeta).toMatchObject({
      stale: false,
      freshness: 'fresh',
      trustTier: 'T0_OWNER',
    })
    expect(nodeById.get('mem-resolved')?.certainty).toBe('verified')
    expect(nodeById.get('mem-resolved')?.extra?.memoryMeta).toMatchObject({
      stale: false,
      freshness: 'fresh',
      trustTier: 'T1_CONFIRMED',
    })
    expect(nodeById.get('mem-stale-suspect')?.certainty).toBe('uncertain')
    expect(nodeById.get('mem-valid-to-past')?.certainty).toBe('uncertain')
  })

  it('delegates directly to shared @deepseek-ai/dsh-avenlo-graph/memory-projection with zero drift', () => {
    expect(applyMemoryGraphLayout).toBe(applySharedLayout)
    expect(resolveMemoryTrustCertainty).toBe(resolveSharedCertainty)

    const rawDtos = [
      { id: 'd1', text: '   ', trustTier: 'T0_OWNER' },
      { id: 'd2', text: 'Inferred observation', trustTier: 'T2_INFERRED' },
      { id: 'd3', text: 'Untrusted external claim', trustTier: 'T3_UNTRUSTED' },
      { id: 'd4', text: 'Bare untrusted claim', trustTier: 'untrusted' },
    ]
    const clientPrepared = prepareMemoryGraphProjection(rawDtos)
    const sharedPrepared = prepareSharedProjection(rawDtos, {
      name: zh.memoryGraphTitle,
      defaultSceneLabel: zh.memoryGraphDefaultScene,
      untitledNodeLabel: zh.memoryGraphUntitledNode,
    })
    expect(clientPrepared).toEqual(sharedPrepared)

    const byId = new Map(clientPrepared.nodes.map(node => [node.id, node]))
    expect(byId.get('d1')?.label).toBe(zh.memoryGraphUntitledNode)
    expect(byId.get('d1')?.certainty).toBe('verified')
    expect(byId.get('d2')?.certainty).toBe('inferred')
    expect(byId.get('d3')?.certainty).toBe('uncertain')
    expect(byId.get('d4')?.certainty).toBe('uncertain')
  })

  it('hardens timestamp parsing against 0/"0"/short-digit traps, enforces <= nowMs half-open expiry, and preserves raw CaMeL tiers', () => {
    const nowMs = 1_797_767_940_000

    // Zero sentinels and short digit strings (which V8 Date.parse turns into year 2000/2001) must NOT trigger false staleness
    expect(isMemoryRecordStale({ id: 'z1', text: 'zero num', validTo: 0, expiresAt: 0 }, nowMs)).toBe(false)
    expect(isMemoryRecordStale({ id: 'z2', text: 'zero str', validTo: '0', expiresAt: '0' }, nowMs)).toBe(false)
    expect(isMemoryRecordStale({ id: 'z3', text: 'short digits', validTo: '42', expiresAt: '-10' }, nowMs)).toBe(false)
    expect(isMemoryRecordStale({ id: 'z4', text: 'padded zeros', validTo: '0000000000000' }, nowMs)).toBe(false)

    // 10-digit Unix seconds (e.g. '1999999999' -> 2033-05-18) vs 12..16 digit epoch-ms and half-open `<= nowMs` expiry
    expect(isMemoryRecordStale({ id: 'u10-future', text: 'future unix sec str', validTo: '1999999999' }, nowMs)).toBe(false)
    expect(isMemoryRecordStale({ id: 'u10-future-num', text: 'future unix sec num', expiresAt: 1_999_999_999 }, nowMs)).toBe(false)
    expect(isMemoryRecordStale({ id: 'u10-past', text: 'past unix sec str', validTo: '1700000000' }, nowMs)).toBe(true)
    expect(isMemoryRecordStale({ id: 'u10-zeros', text: 'ten zeros', validTo: '0000000000' }, nowMs)).toBe(false)
    expect(isMemoryRecordStale({ id: 'e-future', text: 'future', validTo: '1797767940001' }, nowMs)).toBe(false)
    expect(isMemoryRecordStale({ id: 'e-exact-valid-to', text: 'exact validTo', validTo: '1797767940000' }, nowMs)).toBe(true)
    expect(isMemoryRecordStale({ id: 'e-exact-expires', text: 'exact expiresAt', expiresAt: nowMs }, nowMs)).toBe(true)
    expect(isMemoryRecordStale({ id: 'e-past-str', text: 'past str', expiresAt: '1797767939999' }, nowMs)).toBe(true)

    const dtos = normalizeMemoryRecordsToDtos([
      { id: 'r-zero', text: 'Unset validTo sentinel', trustTier: 'T0_OWNER', validTo: 0, updatedAt: '0' },
      { id: 'r-zero-str', text: 'String zero sentinel', trustTier: 'T1_CONFIRMED', validTo: '0', updatedAt: '1797767940000' },
      { id: 'r-exact-exp', text: 'Boundary expired', trustTier: 'T2_CONSOLIDATED', expiresAt: nowMs },
      { id: 'r-deleted', text: 'Soft-deleted record', trustTier: 'T0_OWNER', status: 'deleted' },
      { id: 'r-superseded-at', text: 'Tx-retired record', trustTier: 'T1_CONFIRMED', status: 'active', supersededAt: '2026-12-19T08:00:00.000Z' },
      { id: 'r-unix-2033', text: 'Valid until 2033 unix seconds', trustTier: 'T0_OWNER', validTo: '1999999999', updatedAt: '1999999999' },
      { id: 'r-t3', text: 'CaMeL T3 untrusted', trustTier: 'T3_UNTRUSTED' },
      { id: 'r-bare-untrusted', text: 'Bare untrusted tier', trustTier: 'untrusted' },
    ], nowMs)

    const dtoMap = new Map(dtos.map(d => [d.id, d]))
    expect(dtoMap.get('r-zero')?.stale).toBeUndefined()
    expect(dtoMap.get('r-zero')?.updatedAt).toBeUndefined()
    expect(dtoMap.get('r-zero')?.trustTier).toBe('T0_OWNER')
    expect(dtoMap.get('r-zero-str')?.stale).toBeUndefined()
    expect(dtoMap.get('r-zero-str')?.updatedAt).toBe(1_797_767_940_000)
    expect(dtoMap.get('r-zero-str')?.trustTier).toBe('T1_CONFIRMED')
    expect(dtoMap.get('r-exact-exp')?.stale).toBe(true)
    expect(dtoMap.get('r-deleted')?.stale).toBe(true)
    expect(dtoMap.get('r-superseded-at')?.stale).toBe(true)
    expect(dtoMap.get('r-unix-2033')?.stale).toBeUndefined()
    expect(dtoMap.get('r-unix-2033')?.updatedAt).toBe(1_999_999_999_000)
    expect(dtoMap.get('r-t3')?.trustTier).toBe('T3_UNTRUSTED')
    expect(dtoMap.get('r-bare-untrusted')?.trustTier).toBe('untrusted')

    const projected = buildMemoryGraphDocument(dtos, { name: 'Edge Case Hardening' })
    const nodeMap = new Map(projected.nodes.map(n => [n.id, n]))
    expect(nodeMap.get('r-zero')?.certainty).toBe('verified')
    expect(nodeMap.get('r-zero')?.extra?.memoryMeta).toMatchObject({ trustTier: 'T0_OWNER', stale: false })
    expect(nodeMap.get('r-zero-str')?.certainty).toBe('verified')
    expect(nodeMap.get('r-zero-str')?.extra?.memoryMeta).toMatchObject({
      trustTier: 'T1_CONFIRMED',
      stale: false,
      updatedAt: 1_797_767_940_000,
    })
    expect(nodeMap.get('r-exact-exp')?.certainty).toBe('uncertain')
    expect(nodeMap.get('r-deleted')?.certainty).toBe('uncertain')
    expect(nodeMap.get('r-deleted')?.extra?.memoryMeta).toMatchObject({ stale: true, freshness: 'stale' })
    expect(nodeMap.get('r-superseded-at')?.certainty).toBe('uncertain')
    expect(nodeMap.get('r-superseded-at')?.extra?.memoryMeta).toMatchObject({ stale: true, freshness: 'stale' })
    expect(nodeMap.get('r-unix-2033')?.certainty).toBe('verified')
    expect(nodeMap.get('r-unix-2033')?.extra?.memoryMeta).toMatchObject({
      trustTier: 'T0_OWNER',
      stale: false,
      freshness: 'fresh',
      updatedAt: 1_999_999_999_000,
    })
    expect(nodeMap.get('r-t3')?.certainty).toBe('uncertain')
    expect(nodeMap.get('r-t3')?.extra?.memoryMeta).toMatchObject({ trustTier: 'T3_UNTRUSTED', stale: false })
    expect(nodeMap.get('r-bare-untrusted')?.certainty).toBe('uncertain')
    expect(nodeMap.get('r-bare-untrusted')?.extra?.memoryMeta).toMatchObject({ trustTier: 'untrusted', stale: false })
  })
})
