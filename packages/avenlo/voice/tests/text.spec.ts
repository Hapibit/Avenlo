import { describe, expect, it } from 'vitest'
import { createAssistantMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  extractSpokenSummary,
  lastAssistantTextForTurn,
  resolveSpokenSelection,
  sanitizeSpeechSegment,
  selectSessionSpokenAnswer,
  SentenceChunker,
  SpokenStreamExtractor,
} from '../src/text.ts'

it('rejects a numbered oral selection outside the combined character budget', () => {
  const first = `甲${'本'.repeat(110)}。`
  const second = `乙${'地'.repeat(110)}。`
  const candidates = new Map([[1, first], [2, second]])
  expect(resolveSpokenSelection('[1,2]', candidates, `${first}\n${second}`)).toBeUndefined()
})

function assistantMessage(turn: number, text: string): SessionEvent {
  return {
    type: 'assistant/message',
    seq: SessionSeq(turn),
    time: turn,
    data: {
      turn,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    },
    surfaceOp: 'append',
  }
}

describe('lastAssistantTextForTurn', () => {
  it('ignores assistant text from other turns', () => {
    const events = [assistantMessage(6, 'old'), assistantMessage(7, 'now')]
    expect(lastAssistantTextForTurn(events, 7)).toBe('now')
    expect(lastAssistantTextForTurn(events, 6)).toBe('old')
    expect(lastAssistantTextForTurn(events, 8)).toBe('')
  })

  it('does not mistake tool-call commentary for a final reply', () => {
    const event = {
      type: 'assistant/message',
      seq: SessionSeq(7),
      time: 7,
      data: {
        turn: 7,
        step: 1,
        message: createAssistantMessage({
          content: [
            { type: 'text', text: 'I am still checking.' },
            { type: 'tool-call', id: ToolCallId('fixture-tool'), name: 'fixture', arguments: '{}' },
          ],
          source: { provider: 'mock', model: 'mock' },
        }),
        stream: [],
      },
      surfaceOp: 'append',
    } satisfies SessionEvent
    expect(lastAssistantTextForTurn([event], 7)).toBe('')
  })
})

describe('SentenceChunker', () => {
  it('merges tiny single-character fragments and splits at sentence punctuation with trailing closers', () => {
    const chunker = new SentenceChunker(6)
    expect(chunker.push('好。')).toEqual([])
    expect(chunker.push('我们现在开始推进这项任务！”下一句还在继续')).toEqual([
      '好。我们现在开始推进这项任务！”',
    ])
    expect(chunker.flush()).toBe('下一句还在继续')
    expect(chunker.flush()).toBe('')
  })

  it('splits on newlines and clears buffered tail on reset', () => {
    const chunker = new SentenceChunker(6)
    expect(chunker.push('第一行内容\n未完成的第二句')).toEqual(['第一行内容'])
    chunker.reset()
    expect(chunker.flush()).toBe('')
  })

  it('keeps decimal version numbers intact instead of splitting on internal dots', () => {
    const chunker = new SentenceChunker(6)
    expect(chunker.push('谷歌最新主力模型是 Gemini 2.5 Pro 和 Gemini 2.5 Flash。')).toEqual([
      '谷歌最新主力模型是 Gemini 2.5 Pro 和 Gemini 2.5 Flash。',
    ])
  })
})

describe('SpokenStreamExtractor', () => {
  it('incrementally extracts <spoken> char-by-char while stripping headings, tables, code, and URLs', () => {
    const extractor = new SpokenStreamExtractor()
    const chunker = new SentenceChunker(6)
    const raw = [
      '<spoken>',
      '### 标题不应被朗读',
      '谷歌发布了 **Gemini 2.5 Pro**，详情见 [官方博客](https://blog.google/gemini)！',
      '| 模型 | 指标 |',
      '| --- | --- |',
      '```ts',
      'console.log("ignore code")',
      '```',
      '第二句补充低延迟特性 https://ai.google.dev/models</spoken>',
      '',
      '### 完整正文与 PDF presentationMeta 引文',
      '| Gemini | 100 |',
    ].join('\n')

    const sentences: string[] = []
    let closedAtChar = -1
    for (const [idx, ch] of Array.from(raw).entries()) {
      const slice = extractor.push(ch)
      if (slice.delta) sentences.push(...chunker.push(slice.delta))
      if (slice.closed && closedAtChar < 0) {
        closedAtChar = idx
        const tail = chunker.flush()
        if (tail) sentences.push(tail)
      }
    }
    expect(closedAtChar).toBeGreaterThan(0)
    expect(closedAtChar).toBeLessThan(raw.indexOf('完整正文'))
    expect(sentences.map(sanitizeSpeechSegment)).toEqual([
      '谷歌发布了 Gemini 2.5 Pro，详情见 官方博客！',
      '第二句补充低延迟特性',
    ])
    expect(selectSessionSpokenAnswer(raw)?.text).toContain('Gemini 2.5 Pro')
    expect(selectSessionSpokenAnswer(raw)?.text).not.toContain('console.log')
  })

  it('supports prefix-labelled 语音摘要： up to blank line and ignores unmarked streams', () => {
    const unmarked = new SpokenStreamExtractor()
    expect(unmarked.push('我先帮你查一下最新资料。')).toEqual({ delta: '', closed: false, matched: false })

    const prefixed = new SpokenStreamExtractor()
    const s1 = prefixed.push('语音摘要：服务已恢复正常。')
    expect(s1.matched).toBe(true)
    expect(s1.closed).toBe(false)
    expect(s1.delta).toContain('服务已恢复正常。')
    const s2 = prefixed.push('延迟降至十毫秒\n\n| 节点 | 状态 |')
    expect(s2.closed).toBe(true)
    expect(s2.delta).toContain('延迟降至十毫秒')
    expect(s2.delta).not.toContain('节点')
  })
})

describe('sanitizeSpeechSegment and extractSpokenSummary', () => {
  it('preserves short conversational replies verbatim and strips inline markdown cleanly', () => {
    expect(sanitizeSpeechSegment('请看 [文档](https://example.com) 的 `README` [1]。')).toBe('请看 文档 的 README。')
    expect(extractSpokenSummary('好了，测试已经全部通过。')).toBe('好了，测试已经全部通过。')
  })

  it('bounds a short search paragraph to its first three sentences', () => {
    const raw = '第一句。第二句。第三句。第四句。\n\n详细内容另见下文。'
    expect(extractSpokenSummary(raw, { firstParagraphOnly: true })).toBe('第一句。 第二句。 第三句。')
  })

  it('distills rich markdown search results into conclusion plus 1-3 key points without raw links or headings', () => {
    const raw = [
      '### 谷歌最新模型概览',
      '',
      '谷歌目前最新的是 **Gemini 2.5 Pro** 和 **Gemini 2.5 Flash**。'
      + '前者主打复杂代码和深度推理，后者主打低延迟与性价比。',
      '',
      '| 模型 | 特点 | 来源 |',
      '| --- | --- | --- |',
      '| Gemini 2.5 Pro | 长上下文 | [Blog](https://blog.google/gemini) |',
      '',
      '参考来源：',
      '- https://ai.google.dev/models',
    ].join('\n')
    const summary = extractSpokenSummary(raw)
    expect(summary).toContain('Gemini 2.5 Pro')
    expect(summary).not.toContain('https://')
    expect(summary).not.toContain('###')
    expect(summary).not.toContain('| --- |')
    expect(summary).not.toContain('参考来源')
  })
})
