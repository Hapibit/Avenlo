// A plaque's summary line that stays legible at every zoom: ThoughtDAG's
// ZoomText (MIT, Xia Chen), with its word-level FLIP morph. The node hands in
// a four-step text ladder; the deepest step whose type would be at least
// HANDOFF_PX on screen is shown, and a step change slides the words both
// steps share from their old place (FLIP), fades arriving words in a beat
// later, and fades leaving words out in a ghost of the previous line. Words
// are matched across steps by their index in the abstract step (the longest).
import { Fragment, useLayoutEffect, useMemo, useRef } from 'react'
import type * as React from 'react'
import { useStore, useStoreApi } from '@xyflow/react'
import { LEVEL_FONT, pickLevel } from './ladder.ts'
import { splitWordSpans, type WordSpan } from './zoom-words.ts'
import css from './ZoomText.module.css'

export interface ZoomTextProps {
  /** 由浅到深的文本阶梯：abstract → brief → takeaway → topic（与 LEVEL_FONT 由浅到深对应）。 */
  levels: [string, string, string, string]
}

/** Index of the longest step; LEVEL_FONT numbers from the shortest one. */
const LONGEST = LEVEL_FONT.length - 1

/** ThoughtDAG's morph timing: the slide, arrivals wait 35%, the ghost runs 60%. */
const DURATION_MS = 320
const EASING = 'cubic-bezier(.2,.7,.2,1)'
const GHOST_DURATION_MS = DURATION_MS * 0.6
/** A wall of words switches whole: hundreds of per-word FLIPs were the zoom's CPU spike. */
const MAX_ANIMATED_WORDS = 140

/** Sentence marks; a Latin full stop only ends a sentence before whitespace or at the end. */
const SENTENCE_MARKS = new Set(['。', '！', '？', '；', '…', '!', '?', ';'])
/** Clause marks; the clause is cut before the mark. */
const CLAUSE_MARKS = new Set(['，', '、', '：', '—', ',', ':'])

/** Index of the first end mark in `chars`, -1 when there is none. */
function markIndex(chars: readonly string[], marks: ReadonlySet<string>): number {
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars.at(i) ?? ''
    if (marks.has(ch)) return i
    const next = chars.at(i + 1)
    if (ch === '.' && (next === undefined || /\s/.test(next))) return i
  }
  return -1
}

/** 首句（保留句末标记）；没有句末标记时返回整段去首尾空白文本，结果稳定。 */
export function firstSentenceOf(text: string): string {
  const chars = Array.from(text.trim())
  const end = markIndex(chars, SENTENCE_MARKS)
  return (end < 0 ? chars : chars.slice(0, end + 1)).join('').trim()
}

/** 首句的首个分句（去掉分句标记）；没有分句标记时返回整句。 */
export function firstClauseOf(text: string): string {
  const sentence = firstSentenceOf(text)
  const chars = Array.from(sentence)
  const end = markIndex(chars, CLAUSE_MARKS)
  const clause = (end < 0 ? chars : chars.slice(0, end)).join('').trim()
  return clause || sentence
}

/**
 * LEVEL_FONT 第 `level` 级要显示的文本。`levels` 由 abstract 排到 topic，
 * LEVEL_FONT 由 topic 排到 abstract，因此取 `levels[3 - level]`；该级为空时
 * 向更短一级回退，最坏落到 topic（铭牌摘要行始终有字）。
 */
function textAt(levels: ZoomTextProps['levels'], level: number): string {
  for (let i = LONGEST - level; i <= LONGEST; i += 1) {
    const text = (levels.at(i) ?? '').trim()
    if (text) return text
  }
  return ''
}

/** Level for the live zoom, hysteresis kept across renders; re-renders only when the level changes. */
function useLadderLevel(): number {
  const previous = useRef(0)
  return useStore((s) => {
    previous.current = pickLevel(s.transform[2], previous.current)
    return previous.current
  })
}

/** One rendered word: its span text, source spacing, and identity across steps. */
interface ZoomWord extends WordSpan {
  /** A 文本（最长一级）里的词序号；该级没有的词退化为层级+序号。 */
  key: string
}

const STRIP = /[\s\p{P}\p{S}]/gu

/** 词的去空白、去标点小写形态，用于跨级匹配。 */
function normalizeWord(word: string): string {
  return word.toLowerCase().replace(STRIP, '')
}

/**
 * 给当前级每个词算出身份：它在 A 文本（最长一级）中的出现序号（`a<n>`）。
 * 两级共有的词因此共用 key，换级时做 FLIP；A 文本没有的词用层级+序号兜底。
 */
function keyWords(words: readonly WordSpan[], abstractWords: readonly WordSpan[], level: number): ZoomWord[] {
  const root = abstractWords.map(word => normalizeWord(word.text))
  let cursor = 0
  return words.map((word, index) => {
    const target = normalizeWord(word.text)
    let key = ''
    for (let at = cursor; target !== '' && at < root.length; at += 1) {
      if (root[at] === target) {
        key = `a${String(at)}`
        cursor = at + 1
        break
      }
    }
    return { ...word, key: key === '' ? `l${String(level)}_${String(index)}` : key }
  })
}

interface WordFrame {
  level: number
  words: ZoomWord[]
  rects: Map<string, DOMRect>
}

/** 消失词的幽灵层：铺回上一级整行，保留词隐藏，只让离开的词原地淡出。 */
function fadeGhost(root: HTMLDivElement, before: WordFrame, currentKeys: ReadonlySet<string>): void {
  for (const old of Array.from(root.querySelectorAll('[data-zoom-ghost]'))) old.remove()
  const ghost = document.createElement('div')
  ghost.className = css.ghost ?? ''
  ghost.dataset.zoomGhost = ''
  before.words.forEach((word, index) => {
    if (index > 0 && word.space) ghost.append(' ')
    const span = document.createElement('span')
    span.className = css.word ?? ''
    span.textContent = word.text
    if (currentKeys.has(word.key)) span.style.visibility = 'hidden'
    ghost.append(span)
  })
  root.append(ghost)
  ghost.animate([{ opacity: 0.8 }, { opacity: 0 }], {
    duration: GHOST_DURATION_MS,
    easing: 'ease-in',
  }).onfinish = () => {
    ghost.remove()
  }
}

/** map 层铭牌的摘要行：随缩放换挡，保留词按 FLIP 滑到新位置。 */
export function ZoomText({ levels }: ZoomTextProps): React.JSX.Element {
  const level = useLadderLevel()
  const api = useStoreApi()
  const host = useRef<HTMLDivElement>(null)
  const line = useRef<HTMLDivElement>(null)
  const previous = useRef<WordFrame | null>(null)
  const moves = useRef<Animation[]>([])
  const text = textAt(levels, level)
  const abstractText = textAt(levels, LONGEST)
  const words = useMemo(
    () => keyWords(splitWordSpans(text), splitWordSpans(abstractText), level),
    [abstractText, level, text],
  )

  useLayoutEffect(() => {
    const hostEl = host.current
    const lineEl = line.current
    if (hostEl === null || lineEl === null) return
    for (const move of moves.current) move.cancel()
    moves.current = []
    // 先量新位置再启动动画：记进下一帧的必须是布局位置，而不是动画起始位移。
    const measured = Array.from(lineEl.querySelectorAll<HTMLSpanElement>('[data-word-key]'), span => ({
      span,
      key: span.dataset.wordKey ?? '',
      rect: span.getBoundingClientRect(),
    }))
    const before = previous.current
    const calm = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (before !== null && before.level !== level && !calm && words.length <= MAX_ANIMATED_WORDS
      && typeof lineEl.animate === 'function') {
      const viewportZoom = api.getState().transform[2]
      const zoom = viewportZoom > 0 ? viewportZoom : 1
      const currentKeys = new Set(words.map(word => word.key))
      const running: Animation[] = []
      for (const { span, key, rect } of measured) {
        const old = before.rects.get(key)
        if (old === undefined) {
          // 新增词：延迟到 35% 后再淡入
          running.push(span.animate(
            [{ opacity: 0 }, { opacity: 0, offset: 0.35 }, { opacity: 1 }],
            { duration: DURATION_MS, easing: 'ease-out' },
          ))
          continue
        }
        const dx = (old.left - rect.left) / zoom
        const dy = (old.top - rect.top) / zoom
        if (dx !== 0 || dy !== 0) {
          running.push(span.animate(
            [{ transform: `translate(${String(dx)}px, ${String(dy)}px)` }, { transform: 'none' }],
            { duration: DURATION_MS, easing: EASING },
          ))
        }
      }
      moves.current = running
      const leaving = before.words.filter(word => !currentKeys.has(word.key))
      if (leaving.length > 0) fadeGhost(hostEl, before, currentKeys)
    }
    lineEl.toggleAttribute('data-clipped', lineEl.scrollHeight > lineEl.clientHeight)
    previous.current = { level, words, rects: new Map(measured.map(({ key, rect }) => [key, rect] as const)) }
  }, [api, level, words])

  return (
    <div ref={host} className={css.root} data-zoom-level={level}>
      <div ref={line} className={css.line}>
        {words.map((word, index) => (
          <Fragment key={word.key}>
            {index > 0 && word.space ? ' ' : null}
            <span className={css.word} data-word-key={word.key}>{word.text}</span>
          </Fragment>
        ))}
      </div>
    </div>
  )
}
