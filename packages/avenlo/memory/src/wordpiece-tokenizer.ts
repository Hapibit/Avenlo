/** Zero-dependency pure-JS BERT/BGE WordPiece tokenizer (`vocab.txt`), surrogate-pair safe. */
import { readFileSync } from 'node:fs'

/** Default maximum token sequence length for BGE/BERT encoders (including `[CLS]` and `[SEP]`). */
export const DEFAULT_WORDPIECE_MAX_LENGTH = 512

const DEFAULT_MAX_INPUT_CHARS_PER_WORD = 100
const COMBINING_MARK_RE = /\p{Mn}/gu
const UNICODE_PUNCT_RE = /\p{P}/u
const WHITESPACE_RE = /\s/u

/** Encoded token IDs and attention mask produced by {@link WordPieceTokenizer}. */
export interface WordPieceTokenized {
  /** Integer token IDs aligned to the loaded `vocab.txt`, bounded by `[CLS]` and `[SEP]`. */
  readonly inputIds: number[]
  /** Binary attention mask (`1` for real tokens, `0` for right padding). */
  readonly attentionMask: number[]
}

/** Configuration options for {@link WordPieceTokenizer}. */
export interface WordPieceTokenizerOptions {
  /** Lowercase Latin text and strip combining accents before lookup (defaults to `true`). */
  readonly lowercase?: boolean
  /** Default maximum output sequence length including `[CLS]` and `[SEP]` (defaults to `512`). */
  readonly maxSeqLength?: number
  /** Words longer than this code-point count map directly to `[UNK]` (defaults to `100`). */
  readonly maxInputCharsPerWord?: number
}

function isControlChar(cp: number): boolean {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return false
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || cp === 0xfffd
}

function isCjkCodePoint(cp: number): boolean {
  return (cp >= 0x4e00 && cp <= 0x9fff)
    || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0x20000 && cp <= 0x2a6df)
    || (cp >= 0x2a700 && cp <= 0x2b73f)
    || (cp >= 0x2b740 && cp <= 0x2b81f)
    || (cp >= 0x2b820 && cp <= 0x2ceaf)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0x2f800 && cp <= 0x2fa1f)
}

function isPunctuation(ch: string, cp: number): boolean {
  if (
    (cp >= 33 && cp <= 47)
    || (cp >= 58 && cp <= 64)
    || (cp >= 91 && cp <= 96)
    || (cp >= 123 && cp <= 126)
  ) {
    return true
  }
  return UNICODE_PUNCT_RE.test(ch)
}

function clampMaxLength(requested: number | undefined, fallback: number): number {
  const raw = requested ?? fallback
  if (!Number.isInteger(raw) || raw < 2) {
    throw new Error(`wordpiece-tokenizer: maxLength must be an integer >= 2, got ${String(raw)}`)
  }
  return Math.min(raw, fallback)
}

/**
 * Pure-JS BERT/BGE WordPiece tokenizer supporting CJK character splitting,
 * ASCII/Unicode punctuation isolation, greedy `##` subword segmentation,
 * UTF-16 surrogate-pair safety, and strict sequence truncation.
 */
export class WordPieceTokenizer {
  private readonly vocab: ReadonlyMap<string, number>
  private readonly padId: number
  private readonly unkId: number
  private readonly clsId: number
  private readonly sepId: number
  private readonly lowercase: boolean
  private readonly maxInputCharsPerWord: number

  /** Total vocabulary entries loaded from `vocab.txt`. */
  readonly vocabSize: number
  /** Upper sequence length bound (including `[CLS]` and `[SEP]`). */
  readonly maxSeqLength: number

  private constructor(vocab: ReadonlyMap<string, number>, options?: WordPieceTokenizerOptions) {
    if (vocab.size === 0) {
      throw new Error('wordpiece-tokenizer: vocabulary is empty')
    }
    this.vocab = vocab
    this.vocabSize = vocab.size
    this.padId = vocab.get('[PAD]') ?? 0
    this.unkId = vocab.get('[UNK]') ?? 100
    this.clsId = vocab.get('[CLS]') ?? 101
    this.sepId = vocab.get('[SEP]') ?? 102
    this.lowercase = options?.lowercase ?? true
    const maxLen = options?.maxSeqLength ?? DEFAULT_WORDPIECE_MAX_LENGTH
    if (!Number.isInteger(maxLen) || maxLen < 2) {
      throw new Error(`wordpiece-tokenizer: maxSeqLength must be an integer >= 2, got ${String(maxLen)}`)
    }
    this.maxSeqLength = maxLen
    this.maxInputCharsPerWord = options?.maxInputCharsPerWord ?? DEFAULT_MAX_INPUT_CHARS_PER_WORD
  }

  /**
   * Parse a newline-delimited BERT/BGE `vocab.txt` string into a tokenizer instance.
   * @param vocabText - Raw UTF-8 vocabulary text with one token per line.
   * @param options - Optional lowercasing and length configuration.
   * @returns Ready-to-use {@link WordPieceTokenizer} instance.
   */
  static fromVocabText(vocabText: string, options?: WordPieceTokenizerOptions): WordPieceTokenizer {
    const vocab = new Map<string, number>()
    const lines = vocabText.split(/\r?\n/u)
    let index = 0
    for (const rawLine of lines) {
      const token = rawLine.trim()
      if (token.length === 0 && index === lines.length - 1) continue
      if (token.length === 0) {
        index += 1
        continue
      }
      if (!vocab.has(token)) vocab.set(token, index)
      index += 1
    }
    return new WordPieceTokenizer(vocab, options)
  }

  /**
   * Read and parse a `vocab.txt` file from disk synchronously.
   * @param vocabPath - Absolute or relative path to the UTF-8 `vocab.txt` file.
   * @param options - Optional lowercasing and length configuration.
   * @returns Ready-to-use {@link WordPieceTokenizer} instance.
   */
  static fromVocabFile(vocabPath: string, options?: WordPieceTokenizerOptions): WordPieceTokenizer {
    return WordPieceTokenizer.fromVocabText(readFileSync(vocabPath, 'utf8'), options)
  }

  private basicTokenize(rawText: string): string[] {
    const text = rawText.toWellFormed()
    const tokens: string[] = []
    let buffer = ''
    const flushBuffer = (): void => {
      if (buffer.length > 0) {
        tokens.push(buffer)
        buffer = ''
      }
    }

    for (const ch of text) {
      const cp = ch.codePointAt(0)
      if (cp === undefined || isControlChar(cp)) continue
      if (WHITESPACE_RE.test(ch)) {
        flushBuffer()
        continue
      }
      if (isCjkCodePoint(cp)) {
        flushBuffer()
        tokens.push(ch)
        continue
      }
      if (isPunctuation(ch, cp)) {
        flushBuffer()
        tokens.push(ch)
        continue
      }
      if (this.lowercase && cp < 0x2e80) {
        const folded = ch.toLowerCase().normalize('NFD').replaceAll(COMBINING_MARK_RE, '')
        if (folded.length > 0) buffer += folded
      } else {
        buffer += this.lowercase ? ch.toLowerCase() : ch
      }
    }
    flushBuffer()
    return tokens
  }

  private wordPieceTokenize(token: string, outputIds: number[], maxInner: number): void {
    const chars = Array.from(token)
    if (chars.length > this.maxInputCharsPerWord) {
      if (outputIds.length < maxInner) outputIds.push(this.unkId)
      return
    }
    const directId = this.vocab.get(token)
    if (directId !== undefined) {
      if (outputIds.length < maxInner) outputIds.push(directId)
      return
    }
    const subIds: number[] = []
    let start = 0
    while (start < chars.length) {
      let end = chars.length
      let matchedId: number | undefined
      while (start < end) {
        const slice = chars.slice(start, end).join('')
        const candidate = start > 0 ? `##${slice}` : slice
        const found = this.vocab.get(candidate)
        if (found !== undefined) {
          matchedId = found
          break
        }
        end -= 1
      }
      if (matchedId === undefined) {
        if (outputIds.length < maxInner) outputIds.push(this.unkId)
        return
      }
      subIds.push(matchedId)
      start = end
    }
    for (const id of subIds) {
      if (outputIds.length >= maxInner) break
      outputIds.push(id)
    }
  }

  /**
   * Tokenize a single string into `[CLS] ... [SEP]` token IDs and matching attention mask.
   * @param text - Input text (UTF-16 surrogate-pair safe).
   * @param maxLength - Optional length cap (`<= maxSeqLength`, `>= 2`).
   * @returns Token IDs and all-`1` attention mask truncated to `maxLength`.
   */
  encode(text: string, maxLength?: number): WordPieceTokenized {
    const effectiveMax = clampMaxLength(maxLength, this.maxSeqLength)
    const maxInner = effectiveMax - 2
    const innerIds: number[] = []
    for (const word of this.basicTokenize(text)) {
      if (innerIds.length >= maxInner) break
      this.wordPieceTokenize(word, innerIds, maxInner)
    }
    const inputIds = [this.clsId, ...innerIds, this.sepId]
    const attentionMask = new Array<number>(inputIds.length).fill(1)
    return { inputIds, attentionMask }
  }

  /**
   * Tokenize and right-pad a batch of strings to the longest sequence in the batch (capped at `maxLength`).
   * @param texts - Input strings to encode.
   * @param maxLength - Optional length cap (`<= maxSeqLength`, `>= 2`).
   * @returns Equal-length padded `inputIds` and `attentionMask` matrices aligned to `texts`.
   */
  encodeBatch(
    texts: readonly string[],
    maxLength?: number,
  ): { readonly inputIds: number[][]; readonly attentionMask: number[][] } {
    if (texts.length === 0) return { inputIds: [], attentionMask: [] }
    const effectiveMax = clampMaxLength(maxLength, this.maxSeqLength)
    const encoded = texts.map(item => this.encode(item, effectiveMax))
    let batchMax = 2
    for (const row of encoded) {
      if (row.inputIds.length > batchMax) batchMax = row.inputIds.length
    }
    const inputIds: number[][] = []
    const attentionMask: number[][] = []
    for (const row of encoded) {
      const padCount = batchMax - row.inputIds.length
      if (padCount === 0) {
        inputIds.push(row.inputIds)
        attentionMask.push(row.attentionMask)
      } else {
        inputIds.push([...row.inputIds, ...new Array<number>(padCount).fill(this.padId)])
        attentionMask.push([...row.attentionMask, ...new Array<number>(padCount).fill(0)])
      }
    }
    return { inputIds, attentionMask }
  }
}
