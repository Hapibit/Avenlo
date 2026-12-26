import { describe, expect, it } from 'vitest'
import {
  buildDelegationContextAppend,
  CONTEXT_CHUNK_BYTES,
  chunkLiveContext,
  parseUsageMetrics,
} from '../src/protocol.ts'

describe('live usage metrics', () => {
  it('keeps session.usage.updated fields as metrics without inventing remaining minutes', () => {
    expect(parseUsageMetrics({
      type: 'session.usage.updated',
      usage: { input_tokens: 12, output_tokens: 4, audio: { seconds: 9 } },
    })).toEqual([
      { name: 'input_tokens', value: 12 },
      { name: 'output_tokens', value: 4 },
      { name: 'audio.seconds', value: 9 },
    ])
    expect(parseUsageMetrics({ type: 'session.usage.updated' })).toEqual([])
  })

  it('parses rate_limits.updated remaining as a raw metric', () => {
    expect(parseUsageMetrics({ type: 'rate_limits.updated', remaining: 3 })).toEqual([
      { name: 'remaining', value: 3 },
    ])
  })
})

describe('Frameless Bidi client payloads', () => {
  it('builds delegation context append payloads', () => {
    expect(JSON.stringify(buildDelegationContextAppend('delegation-7', 'The tests now pass.', 'commentary')))
      .toBe('{"type":"delegation.context.append","delegation_item_id":"delegation-7","channel":"commentary","content":[{"type":"input_text","text":"The tests now pass."}]}')
  })
})

describe('live helpers', () => {
  it('chunks UTF-8 safely', () => {
    const text = `${'a'.repeat(497)}🙂${'é漢🙂'.repeat(180)}`
    const chunks = chunkLiveContext(text)
    const encoder = new TextEncoder()
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.join('')).toBe(text)
    for (const chunk of chunks) {
      expect(encoder.encode(chunk).byteLength).toBeLessThanOrEqual(CONTEXT_CHUNK_BYTES)
    }
  })
})
