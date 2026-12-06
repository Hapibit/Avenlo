// ThoughtDAG's word rule (MIT, Xia Chen) as a pure function: the plaque's
// word-level FLIP needs one span per word, while punctuation has to keep
// riding on a neighbour so a line cannot open with a stray comma. The rules:
// whitespace separates; one CJK character is one word; opening marks glue to
// the following word, closing marks to the previous one.

/** 开括号与引号：黏到后一个词（ThoughtDAG ZoomText 的 OPENING）。 */
const OPENING = new Set(Array.from('([{“‘「『【〔〈《〖〘（［｛'))
/** 闭括号、句读与引号：黏到前一个词（ThoughtDAG ZoomText 的 CLOSING）。 */
const CLOSING = new Set(Array.from(',.;:!?)]}”’」』】〕〉》〗〙）］｝。，、；：！？…～%‰'))
/** 中日韩文字（汉字、假名、谚文）各自成词。 */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const SPACE = /\s/u

/** `text` 是否只由开闭标点组成。 */
function marksOnly(text: string): boolean {
  for (const ch of text) {
    if (!OPENING.has(ch) && !CLOSING.has(ch)) return false
  }
  return true
}

/** One word of a split line, and whether the source put whitespace before it. */
export interface WordSpan {
  text: string
  space: boolean
}

/**
 * 把一行拆成词段，并记下原文在该词前是否有空白：FLIP 按词段做 span，
 * 渲染时需要这枚空白决定词与词之间的距离（中文词之间不加空格）。
 *
 * 空白分隔；中日韩字符各自成词；开括号/引号黏到后一个词，闭括号/句读黏到
 * 前一个词；标点只有整段都是标点时才单独成词；结果稳定，空串返回 []。
 * @param text Text to validate, format, or display in the current operation.
 * @returns The matched word spans and their source positions.
 */
export function splitWordSpans(text: string): WordSpan[] {
  const spans: WordSpan[] = []
  let word = ''
  /** 行首或空白后的标点，等下一个词出现再黏上去。 */
  let pending = ''
  /** 上一个词之后出现过空白：下一个词段带空格。 */
  let gap = false
  /** 刚收进一个 CJK 字符：只有标点还能继续黏上来。 */
  let closed = false

  const push = (value: string): void => {
    spans.push({ text: value, space: spans.length > 0 && gap })
    gap = false
  }
  const flush = (): void => {
    if (word !== '') {
      if (marksOnly(word)) pending += word
      else push(word)
    }
    word = ''
    closed = false
  }

  for (const ch of text) {
    if (SPACE.test(ch)) {
      flush()
      gap = true
      continue
    }
    if (CJK.test(ch)) {
      if (closed || (word !== '' && !marksOnly(word))) flush()
      if (word === '' && pending !== '') {
        word = pending
        pending = ''
      }
      word += ch
      closed = true
      continue
    }
    if (OPENING.has(ch)) {
      if (word !== '' && !marksOnly(word)) flush()
      if (word === '' && pending !== '') {
        word = pending
        pending = ''
      }
      word += ch
      closed = false
      continue
    }
    if (CLOSING.has(ch)) {
      if (word !== '') word += ch
      else pending += ch
      continue
    }
    if (closed) flush()
    if (word === '' && pending !== '') {
      word = pending
      pending = ''
    }
    word += ch
    closed = false
  }
  flush()
  if (pending !== '') {
    const last = spans.at(-1)
    if (last === undefined) spans.push({ text: pending, space: false })
    else last.text += pending
  }
  return spans
}

/**
 * Split a line into word spans: consecutive Latin words group, CJK characters stand alone, punctuation sticks to its neighbour.
 * @param text Text to validate, format, or display in the current operation.
 * @returns The word tokens extracted from the source text.
 */
export function splitWords(text: string): string[] {
  return splitWordSpans(text).map(span => span.text)
}
