import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDesktopSkillStore } from '../src/skill-store.ts'
import type { DesktopSkillRecipe } from '../src/types.ts'

function sampleRecipe(id: string, name: string): DesktopSkillRecipe {
  return {
    id,
    name,
    description: 'Run desktop check',
    parameters: ['target'],
    steps: [
      {
        stepIndex: 0,
        action: 'click',
        riskTier: 'R1',
        targetSelector: '{{target}}',
        coords: { x: 10, y: 20 },
      },
    ],
    createdAt: '2026-12-15T10:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
  }
}

const pauseForFsTick = () => new Promise<void>((resolve) => { setTimeout(resolve, 25) })

describe('DesktopSkillStore directory cache freshness', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('does not permanently cache ENOENT empty list and immediately reflects disk additions, deletions, and directory recreation', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'avenlo-skill-store-cache-'))
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }))
    const skillsDir = join(tempRoot, 'skills')
    const store = createDesktopSkillStore({ skillsDir })

    // 1. Initial ENOENT returns [] without permanently poisoning subsequent listSkills() calls.
    expect(await store.listSkills()).toEqual([])

    // 2. Creating the skills directory and adding a recipe externally appears on next listSkills().
    await mkdir(skillsDir, { recursive: true })
    await writeFile(join(skillsDir, 'alpha.json'), JSON.stringify(sampleRecipe('alpha', 'Alpha Recipe')), 'utf8')
    const firstList = await store.listSkills()
    expect(firstList.map(item => item.id)).toEqual(['alpha'])

    // 3. Repeated listSkills() with unchanged directory mtimeMs reuses the cached list.
    const cachedList = await store.listSkills()
    expect(cachedList).toBe(firstList)

    // 4. External file addition bumps directory mtimeMs -> rescans and picks up 'beta' while keeping 'alpha'.
    await pauseForFsTick()
    await writeFile(join(skillsDir, 'beta.json'), JSON.stringify(sampleRecipe('beta', 'Beta Recipe')), 'utf8')
    const afterExternalAdd = await store.listSkills()
    expect(afterExternalAdd.map(item => item.id)).toEqual(['alpha', 'beta'])

    // 5. External file deletion bumps directory mtimeMs -> prunes removed recipe from cache and store.
    await pauseForFsTick()
    await rm(join(skillsDir, 'alpha.json'))
    const afterExternalDelete = await store.listSkills()
    expect(afterExternalDelete.map(item => item.id)).toEqual(['beta'])
    expect(await store.getSkill('alpha')).toBeNull()

    // 6. Unreadable `.json` entry (directory named corrupt.json) and non-json files are ignored gracefully.
    await pauseForFsTick()
    await writeFile(join(skillsDir, 'notes.txt'), 'ignored', 'utf8')
    await mkdir(join(skillsDir, 'corrupt.json'))
    const withUnreadable = await store.listSkills()
    expect(withUnreadable.map(item => item.id)).toEqual(['beta'])

    // 7. Removing the entire directory resets listSkills() back to [] and still recovers if recreated later.
    await rm(skillsDir, { recursive: true, force: true })
    expect(await store.listSkills()).toEqual([])
    await store.saveSkill(sampleRecipe('gamma', 'Gamma Recipe'), true)
    expect((await store.listSkills()).map(item => item.id)).toEqual(['gamma'])

    // 8. Missing delete returns false and invalidates cache safely.
    expect(await store.deleteSkill('does-not-exist')).toBe(false)
  })

  it('rethrows non-ENOENT directory errors from listSkills', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'avenlo-skill-store-err-'))
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }))
    const fileAsDir = join(tempRoot, 'not-a-directory')
    await writeFile(fileAsDir, 'not a dir', 'utf8')

    const store = createDesktopSkillStore({ skillsDir: fileAsDir })
    await expect(store.listSkills()).rejects.toThrow()
  })

  it('detects in-place file overwrites even when directory mtimeMs is unchanged and serializes saveSkill/deleteSkill on writeQueue', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'avenlo-skill-store-inplace-'))
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }))
    const skillsDir = join(tempRoot, 'skills')
    const store = createDesktopSkillStore({ skillsDir })

    await store.saveSkill(sampleRecipe('inplace-1', 'Initial Recipe Name'), true)
    const initialList = await store.listSkills()
    expect(initialList.map(item => item.name)).toEqual(['Initial Recipe Name'])

    // Overwrite alpha file in-place with a different size/mtime while pinning directory mtimeMs unchanged.
    const dirBefore = await stat(skillsDir)
    await pauseForFsTick()
    const filePath = join(skillsDir, 'inplace-1.json')
    await writeFile(
      filePath,
      JSON.stringify(sampleRecipe('inplace-1', 'Updated In-Place Recipe Name (Longer Payload)')),
      'utf8',
    )
    await utimes(skillsDir, dirBefore.atime, dirBefore.mtime)

    const updatedList = await store.listSkills()
    expect(updatedList.map(item => item.name)).toEqual(['Updated In-Place Recipe Name (Longer Payload)'])
    expect((await store.getSkill('inplace-1'))?.name).toBe('Updated In-Place Recipe Name (Longer Payload)')

    // Concurrent saveSkill followed by deleteSkill must always end deleted without race inversion.
    for (let i = 0; i < 8; i += 1) {
      const id = `race-${String(i)}`
      const [saved, deleted] = await Promise.all([
        store.saveSkill(sampleRecipe(id, `Race Save ${String(i)}`), true),
        store.deleteSkill(id),
      ])
      expect(saved.id).toBe(id)
      expect(deleted).toBe(true)
      expect(await store.getSkill(id)).toBeNull()
    }

    // Concurrent deleteSkill followed by saveSkill must always end saved.
    const [deletedMissing, savedAfterDelete] = await Promise.all([
      store.deleteSkill('race-keep'),
      store.saveSkill(sampleRecipe('race-keep', 'Race Keep Recipe'), true),
    ])
    expect(deletedMissing).toBe(false)
    expect(savedAfterDelete.name).toBe('Race Keep Recipe')
    expect((await store.listSkills()).map(item => item.id)).toEqual(['inplace-1', 'race-keep'])
  })
})
