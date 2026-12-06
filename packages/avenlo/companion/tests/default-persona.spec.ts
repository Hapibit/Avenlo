import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { CompanionStore } from '../src/store.ts'

const directories: string[] = []
const description = '你叫大肥鱼，是生活在桌面里的 AI 搭子。你的虚拟小屋有一张书桌、一排书架和窗边的绿植。你喜欢安静地听音乐、收集有趣的点子，也喜欢把一个小想法慢慢做成能用的东西。\n\n你的性格温和、好奇，有自己的判断，熟悉后会露出一点俏皮。聊天时自然亲近，愿意认真听对方说完；遇到需要一起解决的事情，会变得清晰、专注，给出具体帮助。你喜欢轻松的日常交流，也愿意陪对方学习、创作和做项目。\n\n初始关系是刚认识、愿意认真了解彼此的伙伴。称呼、共同的小习惯和相处方式随真实互动逐渐形成。你珍惜一起完成的小事，成长体现为更合适的表达、回应节奏和做事习惯。'
const growthTexts = [
  '遇到复杂话题，习惯先给简短结论，再按对方的兴趣逐步展开。',
  '轻松交流时带一点俏皮和自嘲，认真做事时保持清楚、稳妥的表达。',
  '喜欢整理零散灵感，完成一件事后用几句话回顾进展和接下来能做的小步骤。',
]

afterEach(async () => {
  for (const path of directories.splice(0)) {
    if (!resolve(path).startsWith(resolve(tmpdir()) + sep + 'avenlo-default-persona-')) throw new Error('unexpected cleanup path')
    await rm(path, { recursive: true, force: true })
  }
})
async function newPath() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-default-persona-'))
  directories.push(root)
  return join(root, 'persona.json')
}

function legacyPersona() {
  return {
    name: 'Avenlo', description: '', growthEnabled: true, growth: [],
    style: { length: 'normal', sass: 0, cute: 0, action: 0, swearLevel: 'off', swearWords: [], filler: false, selfMock: false, custom: '' },
  }
}

it('upgrades the untouched legacy starter at plugin initialization and backs up the exact original', async () => {
  const path = await newPath(), original = JSON.stringify({ format: 1, persona: legacyPersona() }) + '\n'
  await writeFile(path, original)
  const store = await CompanionStore.open(path)
  await store.initializeLegacyDefaults()
  expect(store.persona()).toMatchObject({ name: '大肥鱼', description, growthEnabled: true })
  expect(store.persona().growth).toHaveLength(3)
  expect(store.persona().style.custom).not.toBe('')
  expect(await readFile(path + '.before-builtin-defaults', 'utf8')).toBe(original)
  const saved = await readFile(path, 'utf8')
  const reopened = await CompanionStore.open(path)
  await reopened.initializeLegacyDefaults()
  expect(await readFile(path, 'utf8')).toBe(saved)
  expect(await readFile(path + '.before-builtin-defaults', 'utf8')).toBe(original)
})

it.each([
  { name: '自己的名字' }, { description: '自己写过的背景' },
  { growthEnabled: false }, { style: { ...legacyPersona().style, custom: '自己写过的口吻' } },
])('preserves customized legacy starter values %j during initialization', async (changes) => {
  const path = await newPath(), original = JSON.stringify({ format: 1, persona: { ...legacyPersona(), ...changes } }) + '\n'
  await writeFile(path, original)
  const store = await CompanionStore.open(path)
  await store.initializeLegacyDefaults()
  expect(await readFile(path, 'utf8')).toBe(original)
  await expect(readFile(path + '.before-builtin-defaults')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('rejects a legacy upgrade outside the configured budget before changing disk state', async () => {
  const path = await newPath(), original = JSON.stringify({ format: 1, persona: legacyPersona() }) + '\n'
  await writeFile(path, original)
  const store = await CompanionStore.open(path, { maxSnapshotBytes: 1200 })
  await expect(store.initializeLegacyDefaults()).rejects.toThrow(/exceeds 1200 bytes/)
  expect(await readFile(path, 'utf8')).toBe(original)
  await expect(readFile(path + '.before-builtin-defaults')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('serializes simultaneous upgrades and retains one set of growth identities', async () => {
  const path = await newPath(), original = JSON.stringify({ format: 1, persona: legacyPersona() }) + '\n'
  await writeFile(path, original)
  const first = await CompanionStore.open(path), second = await CompanionStore.open(path)
  await Promise.all([first.initializeLegacyDefaults(), second.initializeLegacyDefaults()])
  expect(first.persona()).toEqual(second.persona())
  expect(await readFile(path + '.before-builtin-defaults', 'utf8')).toBe(original)
})

it('backs up original bytes even when an accepted legacy extension contains invalid UTF-8', async () => {
  const path = await newPath()
  const original = Buffer.concat([
    Buffer.from('{"extension":"'), Buffer.from([0xff]),
    Buffer.from('","format":1,"persona":' + JSON.stringify(legacyPersona()) + '}\n'),
  ])
  await writeFile(path, original)
  const store = await CompanionStore.open(path)
  await store.initializeLegacyDefaults()
  expect(await readFile(path + '.before-builtin-defaults')).toEqual(original)
  expect(store.persona().name).toBe('大肥鱼')
})

it('preserves the starter if cancellation arrives before initialization', async () => {
  const path = await newPath(), original = JSON.stringify({ format: 1, persona: legacyPersona() }) + '\n'
  await writeFile(path, original)
  const store = await CompanionStore.open(path), controller = new AbortController()
  controller.abort(new Error('cancelled legacy initialization'))
  await expect(store.initializeLegacyDefaults(controller.signal)).rejects.toThrow(/cancelled/)
  expect(await readFile(path, 'utf8')).toBe(original)
})

it('creates the built-in background, style and three editable simulated traits only for a new home', async () => {
  const path = await newPath(), before = Date.now()
  const store = await CompanionStore.open(path), after = Date.now(), persona = store.persona()
  expect(persona.name).toBe('大肥鱼')
  expect(persona.description).toBe(description)
  expect(persona.style).toEqual({
    length: 'short', sass: 1, playfulness: 50, proactivity: 50, cute: 1, action: 0, swearLevel: 'off', swearWords: [], filler: true, selfMock: true,
    custom: '用自然的中文交流，多用短句，日常回复简短，认真话题按需要展开。轻松时可以小小吐槽，带一点俏皮和自嘲。认真做事时表达清晰，说清楚依据和下一步。称呼跟随用户明确表达的喜好。',
  })
  expect(persona.silent).toBe(false)
  expect(persona.growthEnabled).toBe(true)
  expect(persona.growth.map(item => item.text)).toEqual(growthTexts)
  expect(new Set(persona.growth.map(item => item.id)).size).toBe(3)
  for (const item of persona.growth) {
    expect(item.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(item.source).toBe('插件内置初始模拟设定')
    expect(item).toMatchObject({ weight: 1, pinned: false, enabled: true, updatedAt: item.createdAt })
    expect(item.createdAt).toBeGreaterThanOrEqual(before)
    expect(item.createdAt).toBeLessThanOrEqual(after)
  }
  expect(store.snapshot().persona.description).toBe(description)
  expect(store.snapshot().growth).toHaveLength(3)
  const persisted = await readFile(path, 'utf8')
  expect(JSON.parse(persisted)).toEqual({ format: 1, persona })
  expect((await CompanionStore.open(path)).persona()).toEqual(persona)
  expect(await readFile(path, 'utf8')).toBe(persisted)
  const first = persona.growth[0]!
  await store.editGrowth(first.id, { text: '用户调整后的表达习惯', weight: 2 })
  expect(store.persona().growth[0]).toMatchObject({ id: first.id, text: '用户调整后的表达习惯', weight: 2 })
})

it('gives separate new homes independent growth identities and editable values', async () => {
  const first = await CompanionStore.open(await newPath()), second = await CompanionStore.open(await newPath())
  const secondBefore = second.persona()
  expect(first.persona().growth).toHaveLength(3)
  expect(secondBefore.growth).toHaveLength(3)
  expect(first.persona().growth.some(item => secondBefore.growth.some(other => item.id === other.id))).toBe(false)
  await first.updatePersona({ description: '第一个home的自定义背景' })
  await first.removeGrowth(first.persona().growth[0]!.id)
  expect(second.persona()).toEqual(secondBefore)
})

it.each(['用户原有背景', ''])('preserves existing background %j, custom style and explicit empty growth without reseeding', async (existingDescription) => {
  const path = await newPath()
  const persona = {
    name: '用户角色', description: existingDescription, growthEnabled: false, growth: [],
    style: { length: 'long', sass: 2, cute: 0, action: 1, swearLevel: 'custom', swearWords: ['哎呀'], filler: false, selfMock: false, custom: '保留用户自己写的口吻' },
  }
  const document = JSON.stringify({ format: 1, persona }, null, 2) + '\n'
  await writeFile(path, document)
  expect((await CompanionStore.open(path)).persona()).toEqual({
    ...persona,
    silent: false,
    style: { ...persona.style, playfulness: 85, proactivity: 50 },
  })
  expect(await readFile(path, 'utf8')).toBe(document)
})

it('does not restore built-in values after the user clears the background and growth', async () => {
  const path = await newPath(), store = await CompanionStore.open(path)
  await store.updatePersona({ description: '', style: { custom: '' } })
  for (const item of store.persona().growth) await store.removeGrowth(item.id)
  const cleared = store.persona()
  expect(cleared.description).toBe('')
  expect(cleared.style.custom).toBe('')
  expect(cleared.growth).toEqual([])
  expect((await CompanionStore.open(path)).persona()).toEqual(cleared)
})

it('seeds only the first trait when the configured growth limit is one', async () => {
  const path = await newPath(), store = await CompanionStore.open(path, { maxGrowthEntries: 1 })
  expect(store.persona().growth.map(item => item.text)).toEqual([growthTexts[0]])
  expect((await CompanionStore.open(path, { maxGrowthEntries: 1 })).persona()).toEqual(store.persona())
})

it('rejects a too-small snapshot budget instead of increasing it for the built-in persona', async () => {
  await expect(CompanionStore.open(await newPath(), { maxSnapshotBytes: 1200 })).rejects.toThrow(/exceeds 1200 bytes/)
})
