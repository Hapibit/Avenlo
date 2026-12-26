import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.js'

it('provides every voice settings message in both languages with 100% key parity', () => {
  const allEnKeys = Object.keys(en).sort()
  const allZhKeys = Object.keys(zh).sort()
  expect(allZhKeys).toEqual(allEnKeys)

  const ttsKeys = allEnKeys.filter(key => key.startsWith('settings.tts.'))
  expect(ttsKeys.length).toBeGreaterThan(25)
  for (const key of allEnKeys) {
    expect(en[key as keyof typeof en]).toBeTruthy()
    expect(zh[key as keyof typeof zh]).toBeTruthy()
  }
})

it('never places provider error text into enrollment logs and contains zero native select elements', async () => {
  const source = await readFile(new URL('../src/client/LiveSettings.tsx', import.meta.url), 'utf8')
  expect(source).toContain("console.warn('[avenlo-voice] voice enrollment failed')")
  expect(source).not.toMatch(/console\.(?:warn|error)\([^\n]*,\s*(?:message|error)/u)
  expect(source).not.toMatch(/<select[\s>]/u)
})
