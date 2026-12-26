import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import { LEGACY_BUILTIN_GROWTH_SOURCE } from '../src/growth-evolution-config.ts'
import { CompanionStore } from '../src/store.ts'
import type { GrowthId, GrowthTrait } from '../src/types.ts'

const directories: string[] = []
const description = '你叫大肥鱼，是生活在桌面里的 AI 搭子。你的虚拟小屋有一张书桌、一排书架和窗边的绿植。你喜欢安静地听音乐、收集有趣的点子，也喜欢把一个小想法慢慢做成能用的东西。\n\n你的性格温和、好奇，有自己的判断，熟悉后会露出一点俏皮。聊天时自然亲近，愿意认真听对方说完；遇到需要一起解决的事情，会变得清晰、专注，给出具体帮助。你喜欢轻松的日常交流，也愿意陪对方学习、创作和做项目。\n\n初始关系是刚认识、愿意认真了解彼此的伙伴。称呼、共同的小习惯和相处方式随真实互动逐渐形成。你珍惜一起完成的小事，成长体现为更合适的表达、回应节奏和做事习惯。'
const legacySeedTexts = [
  '遇到复杂话题，习惯先给简短结论，再按对方的兴趣逐步展开。',
  '轻松交流时带一点俏皮和自嘲，认真做事时保持清楚、稳妥的表达。',
  '喜欢整理零散灵感，完成一件事后用几句话回顾进展和接下来能做的小步骤。',
]

afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const path of directories.splice(0)) {
    if (!resolve(path).startsWith(resolve(tmpdir()) + sep + 'avenlo-default-persona-')) throw new Error('unexpected cleanup path')
    await rm(path, { recursive: true, force: true })
  }
})

async function newDbPath() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-default-persona-'))
  directories.push(root)
  return join(root, 'avenlo-core.sqlite')
}

it('creates the built-in background and style with zero hardcoded simulated traits in avenlo-core.sqlite', async () => {
  const path = await newDbPath()
  const store = await CompanionStore.open(path), persona = store.persona()
  expect(persona.name).toBe('大肥鱼')
  expect(persona.description).toBe(description)
  expect(persona.style).toEqual({
    length: 'short', sass: 1, playfulness: 50, proactivity: 50, cute: 1, action: 0, swearLevel: 'off', swearWords: [], filler: true, selfMock: true,
    custom: '用自然的中文交流，多用短句，日常回复简短，认真话题按需要展开。轻松时可以小小吐槽，带一点俏皮和自嘲。认真做事时表达清晰，说清楚依据和下一步。称呼跟随用户明确表达的喜好。',
  })
  expect(persona.silent).toBe(false)
  expect(persona.growthEnabled).toBe(true)
  expect(persona.growth).toEqual([])
  expect(persona.growthAutoEvolveEnabled).toBe(true)
  expect(persona.growthAutoEvolveEvery).toBe(30)
  expect(persona.growthTurnsSinceLastEvolve).toBe(0)
  expect(persona.growthLastEvolvedAt).toBeUndefined()
  expect(persona.growthLastEvolveSummary).toBeUndefined()
  expect(store.snapshot().persona.description).toBe(description)
  expect(store.snapshot().growth).toEqual([])
  const files = await readdir(resolve(path, '..'))
  expect(files.some(name => name.endsWith('.json'))).toBe(false)
  expect(files).toContain('avenlo-core.sqlite')

  const reopened = await CompanionStore.open(path)
  expect(reopened.persona()).toEqual(persona)
  const added = await store.addGrowth({ text: '用户调整后的表达习惯', source: '用户界面直接编辑的模拟特征；非真实经历' })
  await store.editGrowth(added.id, { text: '用户微调后的表达习惯', weight: 2 })
  expect(store.persona().growth[0]).toMatchObject({ id: added.id, text: '用户微调后的表达习惯', weight: 2 })
  reopened.dispose()
  store.dispose()
})

it('gives separate new homes independent editable values with zero initial seed leakage', async () => {
  const first = await CompanionStore.open(await newDbPath()), second = await CompanionStore.open(await newDbPath())
  const secondBefore = second.persona()
  expect(first.persona().growth).toEqual([])
  expect(secondBefore.growth).toEqual([])
  const added = await first.addGrowth({ text: '第一个 home 的真实成长', source: '用户界面直接编辑的模拟特征；非真实经历' })
  await first.updatePersona({ description: '第一个home的自定义背景' })
  expect(first.persona().growth.map(item => item.id)).toEqual([added.id])
  expect(second.persona()).toEqual(secondBefore)
  first.dispose()
  second.dispose()
})

it('does not restore built-in values after the user clears the background and growth', async () => {
  const path = await newDbPath(), store = await CompanionStore.open(path)
  await store.updatePersona({ description: '', style: { custom: '' } })
  const cleared = store.persona()
  expect(cleared.description).toBe('')
  expect(cleared.style.custom).toBe('')
  expect(cleared.growth).toEqual([])
  const reopened = await CompanionStore.open(path)
  expect(reopened.persona()).toEqual(cleared)
  reopened.dispose()
  store.dispose()
})

it('auto-cleans legacy unpinned un-evidenced hardcoded growth seeds on open while preserving pinned, evidenced, and user entries', async () => {
  const path = await newDbPath()
  const initial = await CompanionStore.open(path)
  initial.dispose()

  const now = 1_800_000_000_000
  const seedTraits: GrowthTrait[] = [
    ...legacySeedTexts.map((text, idx) => ({
      id: `legacy-seed-${idx + 1}` as GrowthId,
      text,
      source: LEGACY_BUILTIN_GROWTH_SOURCE,
      weight: 1,
      pinned: false,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    })),
    {
      id: 'legacy-pinned' as GrowthId,
      text: '被主人置顶保留的旧预设',
      source: LEGACY_BUILTIN_GROWTH_SOURCE,
      weight: 1,
      pinned: true,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'legacy-evidenced' as GrowthId,
      text: '带有真实记忆证据的旧条目',
      source: LEGACY_BUILTIN_GROWTH_SOURCE,
      weight: 1,
      pinned: false,
      enabled: true,
      evidenceMemoryIds: ['mem-real-1'],
      evidenceStatus: 'grounded',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'user-manual' as GrowthId,
      text: '主人手动添加的表达习惯',
      source: '用户界面直接编辑的模拟特征；非真实经历',
      weight: 1,
      pinned: false,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'real-evolved' as GrowthId,
      text: '讨论代码架构时先给结论再展开细节',
      source: '跨端相处演化（QQ + 电脑）',
      weight: 1.5,
      pinned: false,
      enabled: true,
      evidenceMemoryIds: ['qq-owner:e1:9'],
      evidenceStatus: 'grounded',
      createdAt: now,
      updatedAt: now,
    },
  ]

  const db = openCompanionCoreDb(path)
  try {
    db.withImmediateTx((_db, prepare) => {
      const insertInsight = prepare(
        `INSERT INTO persona_insights (
           id, text, source, weight, pinned, enabled, has_memory_evidence, evidence_status, created_at, updated_at, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertEvidence = prepare('INSERT OR IGNORE INTO persona_insight_evidence (insight_id, memory_id) VALUES (?, ?)')
      for (const item of seedTraits) {
        const evidenceIds = item.evidenceMemoryIds ?? []
        insertInsight.run(
          item.id, item.text, item.source, item.weight, item.pinned ? 1 : 0, item.enabled ? 1 : 0,
          evidenceIds.length > 0 ? 1 : 0, item.evidenceStatus ?? null, item.createdAt, item.updatedAt, JSON.stringify(item),
        )
        for (const memId of evidenceIds) insertEvidence.run(item.id, memId)
      }
    })
  } finally {
    db.close()
  }

  const migrated = await CompanionStore.open(path)
  const remainingIds = migrated.persona().growth.map(item => item.id)
  expect(remainingIds).toEqual(['legacy-pinned', 'legacy-evidenced', 'user-manual', 'real-evolved'])
  migrated.dispose()

  const verifyDb = openCompanionCoreDb(path)
  try {
    const persistedIds = verifyDb.withRead((_db, prepare) => (
      prepare('SELECT id FROM persona_insights ORDER BY rowid ASC').all() as { id: string }[]
    ), []).map(row => row.id)
    expect(persistedIds).toEqual(['legacy-pinned', 'legacy-evidenced', 'user-manual', 'real-evolved'])
  } finally {
    verifyDb.close()
  }

  const reopened = await CompanionStore.open(path)
  expect(reopened.persona().growth.map(item => item.id)).toEqual(['legacy-pinned', 'legacy-evidenced', 'user-manual', 'real-evolved'])
  reopened.dispose()
})

it('rejects a too-small snapshot budget instead of increasing it for the built-in persona', async () => {
  await expect(CompanionStore.open(await newDbPath(), { maxSnapshotBytes: 1200 })).rejects.toThrow(/exceeds 1200 bytes/)
})
