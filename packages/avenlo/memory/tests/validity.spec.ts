import { expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { memoryId } from '../src/durable.ts'
import { factDependency, memoryValidity } from '../src/validity.ts'
import type { MemoryRecord } from '../src/types.ts'

function record(index: number): MemoryRecord {
  const id = memoryId(`dag-${index}`)
  return { id, factId: id, category: 'shared_experience', text: `已批准派生 ${index}`, status: 'active', scope: { kind: 'global' }, lastUsedAt: '2026-11-11T00:00:00.000Z', useCount: 0, approvedBy: 'synthetic-user-approval', createdAt: '2026-11-11T00:00:00.000Z', source: { sessionId: SessionId('graph-fixture'), seqs: [1], detail: '合法合成派生图', nature: 'observed' } }
}

it('does not hide a historical derivation cycle inside a merged result', () => {
  const first = record(0), second = record(1), merged = record(2)
  first.status = 'superseded'; second.status = 'superseded'
  first.derivedFrom = [second.id]; second.derivedFrom = [first.id]
  merged.factId = first.factId; merged.historyFrom = [first.id, second.id]
  expect(memoryValidity({ records: [first, second, merged] })(merged.id)).toBe(false)
})

it('evaluates a shared-ancestor DAG within a linear record-read budget', () => {
  let reads = 0
  const rows = Array.from({ length: 40 }, (_, index) => {
    const item = record(index)
    const parents = index < 2 ? [] : [memoryId(`dag-${index - 1}`), memoryId(`dag-${index - 2}`)]
    Object.defineProperty(item, 'derivedFrom', { enumerable: true, get() {
      if (++reads > 160) throw new Error('shared ancestry was repeatedly expanded')
      return parents
    } })
    return item
  })
  const valid = memoryValidity({ records: rows })
  expect(valid(memoryId('dag-39'))).toBe(true)
  for (const item of rows) expect(valid(item.id)).toBe(true)
  expect(reads).toBeLessThanOrEqual(rows.length * 4)
})

it('rejects cycles and deleted parents and recomputes for a new document snapshot', () => {
  const first = record(0), second = record(1)
  first.derivedFrom = [second.id]
  second.derivedFrom = [first.id]
  expect(memoryValidity({ records: [first, second] })(first.id)).toBe(false)
  first.derivedFrom = []
  second.derivedFrom = [first.id]
  expect(memoryValidity({ records: [first, second] })(second.id)).toBe(true)
  first.status = 'deleted'
  expect(memoryValidity({ records: [first, second] })(second.id)).toBe(false)
})

it('bounds the negative ancestry query used by replacement validation on the same shared DAG', () => {
  let reads = 0
  const rows = Array.from({ length: 40 }, (_, index) => {
    const item = record(index)
    const parents = index < 2 ? [] : [memoryId(`dag-${index - 1}`), memoryId(`dag-${index - 2}`)]
    Object.defineProperty(item, 'derivedFrom', { enumerable: true, get() {
      if (++reads > 160) throw new Error('negative ancestry query repeatedly expanded the same graph')
      return parents
    } })
    return item
  })
  const separate = record(40)
  const depends = factDependency({ records: [...rows, separate] }, separate.factId)
  expect(depends(rows[39]!.id)).toBe(false)
  expect(depends(separate.id)).toBe(true)
  expect(reads).toBeLessThanOrEqual(rows.length * 4)
})
