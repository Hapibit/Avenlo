import { describe, expect, it } from 'vitest'
import { computeActivations, normalizeParticipants, parseMessages, sequenceHeight, sequenceWidth } from '../src/client/sequence.ts'

describe('parseMessages', () => {
  it('parses solid arrows with and without surrounding spaces', () => {
    expect(parseMessages(['A -> B: request', 'A->B:request'])).toEqual([
      { from: 'A', to: 'B', label: 'request', dashed: false },
      { from: 'A', to: 'B', label: 'request', dashed: false },
    ])
  })

  it('parses dashed return arrows with and without surrounding spaces', () => {
    expect(parseMessages(['A --> B: response', 'B-->A:response'])).toEqual([
      { from: 'A', to: 'B', label: 'response', dashed: true },
      { from: 'B', to: 'A', label: 'response', dashed: true },
    ])
  })

  it('keeps spaces and Chinese inside participant names and trims the edges', () => {
    expect(parseMessages(['  用户 服务  ->  数据库 主库 :  发起 查询 '])).toEqual([
      { from: '用户 服务', to: '数据库 主库', label: '发起 查询', dashed: false },
    ])
  })

  it('allows an omitted colon or an empty label', () => {
    expect(parseMessages(['A -> B', 'A -> B:', 'A -> B:   '])).toEqual([
      { from: 'A', to: 'B', label: '', dashed: false },
      { from: 'A', to: 'B', label: '', dashed: false },
      { from: 'A', to: 'B', label: '', dashed: false },
    ])
  })

  it('keeps colons after the first one inside the label', () => {
    expect(parseMessages(['A -> B: retry: 3'])).toEqual([
      { from: 'A', to: 'B', label: 'retry: 3', dashed: false },
    ])
  })

  it('allows self messages', () => {
    expect(parseMessages(['A -> A: think'])).toEqual([
      { from: 'A', to: 'A', label: 'think', dashed: false },
    ])
  })

  it('ignores lines that cannot match instead of throwing', () => {
    expect(parseMessages([
      '',
      'no arrow here',
      '-> B: missing from',
      'A -> : missing to',
      'A -> B: kept',
      '   ',
    ])).toEqual([{ from: 'A', to: 'B', label: 'kept', dashed: false }])
  })
})

describe('normalizeParticipants', () => {
  it('trims names, drops blanks and duplicates, and preserves first-seen order', () => {
    expect(normalizeParticipants([' 用户 ', 'A', '', '   ', 'A', '用户', 'B']))
      .toEqual(['用户', 'A', 'B'])
  })

  it('returns an empty list unchanged', () => {
    expect(normalizeParticipants([])).toEqual([])
  })
})

describe('sequenceWidth', () => {
  it('uses 160px per participant but never less than 420px', () => {
    expect(sequenceWidth([])).toBe(420)
    expect(sequenceWidth(['A'])).toBe(420)
    expect(sequenceWidth(['A', 'B'])).toBe(420)
    expect(sequenceWidth(['A', 'B', 'C', 'D', 'E'])).toBe(800)
  })
})

describe('sequenceHeight', () => {
  it('uses 96px header plus 48px per message, never less than 200px', () => {
    expect(sequenceHeight(0)).toBe(200)
    expect(sequenceHeight(1)).toBe(200)
    expect(sequenceHeight(3)).toBe(240)
  })
})

describe('computeActivations', () => {
  it('opens a bar on each call receiver and closes it on the matching reply', () => {
    const runs = computeActivations(parseMessages([
      '用户 -> 网关: 登录',
      '网关 -> 数据库: 查询用户',
      '数据库 --> 网关: 用户记录',
      '网关 --> 用户: 令牌',
    ]))
    expect(runs.get('用户')).toBeUndefined()
    expect(runs.get('网关')).toEqual([{ start: 0, end: 3 }])
    expect(runs.get('数据库')).toEqual([{ start: 1, end: 2 }])
  })

  it('merges nested calls into the outermost bar', () => {
    const runs = computeActivations(parseMessages([
      'A -> B: one',
      'B -> C: two',
      'C --> B: two done',
      'B --> A: one done',
    ]))
    expect(runs.get('B')).toEqual([{ start: 0, end: 3 }])
    expect(runs.get('C')).toEqual([{ start: 1, end: 2 }])
  })

  it('ignores a reply that matches no open call', () => {
    const runs = computeActivations(parseMessages(['A --> B: late']))
    expect([...runs.keys()]).toEqual([])
  })

  it('keeps a self message to its own row unless a bar is already open', () => {
    const single = computeActivations(parseMessages(['A -> A: think']))
    expect(single.get('A')).toEqual([{ start: 0, end: 0 }])
    const nested = computeActivations(parseMessages(['A -> B: call', 'B -> B: retry']))
    expect(nested.get('B')).toEqual([{ start: 0, end: 1 }])
  })

  it('runs an unanswered call to the last row', () => {
    const runs = computeActivations(parseMessages(['A -> B: call', 'A -> C: other']))
    expect(runs.get('B')).toEqual([{ start: 0, end: 1 }])
    expect(runs.get('C')).toEqual([{ start: 1, end: 1 }])
  })
})
