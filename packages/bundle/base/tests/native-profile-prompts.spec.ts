import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as yaml from 'js-yaml'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { evaluate } from '@deepseek-ai/cordis-plugin-loader'

type PatchRow = {
  id?: string
  config?: { personaPrefix?: string | { __jsExpr: string } }
  insert?: PatchRow[]
}

function readPrefix(profile: string): string | { __jsExpr: string } {
  const parsed = yaml.load(
    readFileSync(new URL(`../../${profile}/cordis.patch.yml`, import.meta.url), 'utf8'),
    { schema: entryListSchema },
  ) as PatchRow[]
  const rows = parsed.flatMap(row => [row, ...(row.insert ?? [])])
  const prefix = rows.find(row => row.id === 'system-prompt')?.config?.personaPrefix
  if (prefix === undefined) throw new Error(`${profile} must configure its native personaPrefix`)
  return prefix
}

function defaultPrefix(profile: string): string {
  const prefix = readPrefix(profile)
  const resolved: unknown = typeof prefix === 'string'
    ? prefix
    : evaluate({ process: { env: {} } }, prefix.__jsExpr)
  if (typeof resolved !== 'string') throw new TypeError(`${profile} prefix must resolve to text`)
  return resolved
}

describe('native profile working prompts', () => {
  for (const profile of ['web-app', 'headless', 'sdk-app', 'acp-app', 'sdk-minimal']) {
    it(`${profile} follows intent and completes authorized work with evidence`, () => {
      const prefix = defaultPrefix(profile)
      expect(prefix).toMatch(/explain.*plan.*execute/i)
      expect(prefix).toMatch(/enough information.*existing authorization/i)
      expect(prefix).toMatch(/necessary.*complete.*changes/i)
      expect(prefix).toMatch(/current files.*sources/i)
      expect(prefix).toMatch(/relevant.*checks/i)
      expect(prefix).toMatch(/unrelated.*changes/i)
      expect(prefix).toMatch(/cancel|stop request/i)
      expect(prefix).toMatch(/permissions.*approval/i)
      expect(prefix).toMatch(/tool.*(content|output).*authorization/i)
      expect(prefix).toMatch(/failed.*skipped.*unverified/i)
      expect(prefix).toMatch(/local.*(checks|tests).*live.*(behavior|validation)/i)
      expect(prefix).toMatch(/automatic continuation.*not.*user contribution.*authorization/i)
      expect(prefix).toMatch(/wait only on work that depends on it.*continue independent authorized work/i)
      expect(prefix).toMatch(/conversational handoff does not establish that the runtime has paused/i)
      expect(prefix).toContain('## Intent & Workflow')
      expect(prefix).toContain('## Engineering & Task Discipline')
      expect(prefix).toContain('## Using Tools')
      expect(prefix).toContain('## Verification & Output Style')
      expect(prefix).toMatch(/never fabricate file paths, symbols, or APIs/i)
      expect(prefix).toMatch(/instead of blindly retrying identical failing commands/i)
      expect(prefix).toMatch(/security vulnerabilities/i)
      expect(prefix).toMatch(/Prioritize technical accuracy over agreement/i)
      if (profile === 'web-app') {
        expect(prefix).toContain('avenlo_kb_search')
        expect(prefix).toContain('avenlo_kb_read')
      } else if (profile === 'sdk-minimal') {
        expect(prefix).toMatch(/batch independent read-only checks efficiently/i)
      } else {
        expect(prefix).toMatch(/Issue independent read-only tool calls in parallel/i)
      }
    })

    it(`${profile} keeps personality and memory with their existing owners`, () => {
      const prefix = defaultPrefix(profile)
      expect(prefix).toMatch(/personality.*memory.*existing.*owners/i)
      expect(prefix).toMatch(/do not create a separate durable persona or memory store for yourself without authorization/i)
      expect(prefix).toMatch(new RegExp(
        'fictional or simulated character background, keep it distinct from '
        + 'real user facts, real assistant experiences, and real shared experiences', 'i',
      ))
      expect(prefix).not.toMatch(/(?:you are|i am)\s+(?:the\s+)?Avenlo\b|大肥鱼|Claude Code|TODO\(human\)|2-10 line/iu)
    })

    it(`${profile} describes the harness without naming the assistant after it`, () => {
      const prefix = defaultPrefix(profile)
      const product = profile === 'web-app' ? 'Avenlo' : 'DeepSeek Harness'
      const opening = profile === 'sdk-minimal'
        ? `You are an AI assistant operating in ${product}.`
        : `You are an AI assistant powered by the {{model}} model, operating in ${product}.`
      expect(prefix.slice(0, opening.length)).toBe(opening)
    })
  }

  it('preserves sdk-minimal explicit environment overrides, including empty text', () => {
    const prefix = readPrefix('sdk-minimal')
    if (typeof prefix === 'string') throw new TypeError('sdk-minimal must keep its !!js override')
    expect(evaluate({ process: { env: { DSH_SYSTEM_PROMPT: 'Custom system prompt' } } }, prefix.__jsExpr))
      .toBe('Custom system prompt')
    expect(evaluate({ process: { env: { DSH_SYSTEM_PROMPT: '' } } }, prefix.__jsExpr)).toBe('')
  })
})
