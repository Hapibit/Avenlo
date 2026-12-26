/** Transient chatter normalization adapted from dsh-dafeiyu-home 1.3.4. */
import { stripToolCallMarkup } from './ephemeral-chat.ts'

function normalize(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
}

function bigrams(text: string): Set<string> {
  const result = new Set<string>()
  for (let index = 0; index < text.length - 1; index++) result.add(text.slice(index, index + 2))
  return result
}

/**
 * Recognize the model's explicit decision to remain quiet.
 * @param output - The model's temporary chatter output.
 * @returns Display text, or an empty string for the skip marker.
 */
export function parseWhisperOutput(output: string): string {
  const text = stripToolCallMarkup(output).trim()
  return /^\[SKIP\]$/iu.test(text) ? '' : text
}

/**
 * Check one candidate against the last published line for the same pet and Session.
 * @param candidate - Newly generated display text.
 * @param previous - The most recent published display text in this Session.
 * @returns Whether the candidate is an exact or near repeat.
 */
export function isRepeatedWhisper(candidate: string, previous: string): boolean {
  const current = normalize(candidate)
  const prior = normalize(previous)
  if (current === prior) return current.length > 0
  if (current.length < 6 || prior.length < 6) return false
  const currentPairs = bigrams(current)
  const priorPairs = bigrams(prior)
  let common = 0
  for (const pair of currentPairs) if (priorPairs.has(pair)) common++
  const similarity = common / (currentPairs.size + priorPairs.size - common)
  return similarity >= 0.52 || (current.slice(0, 8) === prior.slice(0, 8) && similarity >= 0.3)
}

/**
 * Check whether a generated whisper candidate repeats any recent whisper line.
 * @param candidate - Newly generated display text.
 * @param history - Recent whisper lines kept for deduplication.
 * @returns True when the candidate repeats any line in history.
 */
export function hasRecentWhisper(candidate: string, history: readonly string[]): boolean {
  return history.some(prev => isRepeatedWhisper(candidate, prev))
}
