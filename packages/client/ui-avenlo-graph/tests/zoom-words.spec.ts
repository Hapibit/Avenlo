import { describe, expect, it } from 'vitest'
import { splitWordSpans, splitWords } from '../src/client/zoom-words.ts'

describe('splitWords', () => {
  it('keeps consecutive Latin letters and digits in one word', () => {
    expect(splitWords('Build a graph in 2026')).toEqual(['Build', 'a', 'graph', 'in', '2026'])
  })

  it('stands every CJK character alone', () => {
    expect(splitWords('你好世界')).toEqual(['你', '好', '世', '界'])
    expect(splitWords('こんにちは')).toEqual(['こ', 'ん', 'に', 'ち', 'は'])
    expect(splitWords('안녕하세요')).toEqual(['안', '녕', '하', '세', '요'])
  })

  it('keeps mixed Latin and CJK runs in source order', () => {
    expect(splitWords('AI 很好用')).toEqual(['AI', '很', '好', '用'])
    expect(splitWords('用React画图')).toEqual(['用', 'React', '画', '图'])
    expect(splitWords('Graph 图 (node), ok？')).toEqual(['Graph', '图', '(node),', 'ok？'])
  })

  it('sticks closing punctuation backward and opening punctuation forward', () => {
    expect(splitWords('Hello, world!')).toEqual(['Hello,', 'world!'])
    expect(splitWords('你好，世界！')).toEqual(['你', '好，', '世', '界！'])
    expect(splitWords('see (the graph)')).toEqual(['see', '(the', 'graph)'])
    expect(splitWords('（注意）')).toEqual(['（注', '意）'])
    expect(splitWords('a,b(c)')).toEqual(['a,b', '(c)'])
  })

  it('never leaves punctuation alone unless the whole line is punctuation', () => {
    expect(splitWords('。')).toEqual(['。'])
    expect(splitWords('…!?')).toEqual(['…!?'])
    expect(splitWords(') hello')).toEqual([')hello'])
    expect(splitWords('Hello ( World')).toEqual(['Hello', '(World'])
    expect(splitWords('see (')).toEqual(['see('])
  })

  it('returns no words for empty or whitespace-only text', () => {
    expect(splitWords('')).toEqual([])
    expect(splitWords(' \n\t ')).toEqual([])
  })

  it('is stable across calls', () => {
    const line = 'Graph 图 (node), ok？'
    expect(splitWords(line)).toEqual(splitWords(line))
    expect(splitWordSpans(line)).toEqual(splitWordSpans(line))
  })
})

describe('splitWordSpans', () => {
  it('remembers whether the source had whitespace before each word', () => {
    expect(splitWordSpans('Hello, world!')).toEqual([
      { text: 'Hello,', space: false },
      { text: 'world!', space: true },
    ])
    expect(splitWordSpans('你好 世界')).toEqual([
      { text: '你', space: false },
      { text: '好', space: false },
      { text: '世', space: true },
      { text: '界', space: false },
    ])
  })
})
