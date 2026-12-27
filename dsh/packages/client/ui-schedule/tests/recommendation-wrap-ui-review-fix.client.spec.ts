/** Regression checks for schedule recommendation card orphan-line prevention (V-07). */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const scheduleCss = readFileSync(
  fileURLToPath(new URL('../src/client/TaskManagerPage.module.css', import.meta.url)),
  'utf8',
)

function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = source.match(new RegExp(`^${escaped}\\s*\\{([^}]+)\\}`, 'm'))
  if (match === null) throw new Error(`Missing rule for ${selector}`)
  return match[1]!
}

describe('schedule recommendation typography wrapping (V-07)', () => {
  it('applies text-wrap: pretty and overflow-wrap: break-word to recommendation descriptions', () => {
    const description = ruleBody(scheduleCss, '.recommendationDescription')
    expect(description).toContain('text-wrap: pretty;')
    expect(description).toContain('overflow-wrap: break-word;')
  })

  it('applies text-wrap: balance to recommendation titles', () => {
    const title = ruleBody(scheduleCss, '.recommendationTitle')
    expect(title).toContain('text-wrap: balance;')
  })
})
