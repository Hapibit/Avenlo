import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { HomeLifeStore } from '../src/life-store.ts'

const dirs: string[] = []
afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dir of dirs.splice(0)) {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-proactive-life-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  }
})

const signal = () => new AbortController().signal

describe('HomeLifeStore optional proactive budget persistence', () => {
  it('persists and reloads pet-less proactive settings without altering defaultLifeSettings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-proactive-life-'))
    dirs.push(root)
    const directory = join(root, 'companion')
    const store = await HomeLifeStore.open(directory)

    await store.apply({
      kind: 'settings',
      settings: {
        proactiveEnabled: false,
        proactiveVoiceEnabled: false,
        proactiveVoiceHotkey: 'Ctrl+Shift+V',
        proactiveDailyMaxTurns: 5,
        proactiveDailyMaxTokens: 2400,
      },
    }, { human: true }, signal())

    const reopened = await HomeLifeStore.open(directory)
    expect(reopened.overview('2026-12-08').settings).toMatchObject({
      proactiveEnabled: false,
      proactiveVoiceEnabled: false,
      proactiveVoiceHotkey: 'Ctrl+Shift+V',
      proactiveDailyMaxTurns: 5,
      proactiveDailyMaxTokens: 2400,
    })

    // Rejects invalid bounds cleanly.
    await expect(reopened.apply({
      kind: 'settings',
      settings: { proactiveDailyMaxTurns: 999 },
    }, { human: true }, signal())).rejects.toThrow(/proactiveDailyMaxTurns/u)
    await expect(reopened.apply({
      kind: 'settings',
      settings: { proactiveVoiceHotkey: 'bad\nkey' },
    }, { human: true }, signal())).rejects.toThrow(/proactiveVoiceHotkey/u)
  })
})
