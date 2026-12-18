/**
 * Strict camelCase/snake_case argument validation for `avenlo_practice_boundary(action="protect")`.
 * Rejects non-array inputs, non-string array entries, and conflicting dual keys so existing
 * `allowGlobs` / `protectedGlobs` rules are never silently wiped.
 */
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { pickDefined } from './shared.ts'

function readStrictStringArray(
  raw: Record<string, unknown>,
  primaryKey: string,
  aliasKey: string,
): readonly string[] | undefined {
  const hasPrimary = Object.hasOwn(raw, primaryKey) && raw[primaryKey] !== undefined
  const hasAlias = Object.hasOwn(raw, aliasKey) && raw[aliasKey] !== undefined
  if (hasPrimary && hasAlias) {
    throw new ToolArgsError([`practice: 请勿同时传入 ${primaryKey} 与别名 ${aliasKey}。`])
  }
  const value = hasPrimary ? raw[primaryKey] : raw[aliasKey]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new ToolArgsError([`practice: ${primaryKey} 必须为字符串数组（如 ["src/core/**"]）。`])
  }
  return value as readonly string[]
}

/**
 * Reject unknown keys on `avenlo_practice_boundary` for any action (`status`, `protect`, `clear`).
 * @param rawArgs - Raw argument object supplied to `avenlo_practice_boundary`.
 * @param action - Validated boundary action selector.
 */
export function assertPracticeBoundaryKeys(rawArgs: Record<string, unknown>, action: 'status' | 'protect' | 'clear'): void {
  const allowed = action === 'protect'
    ? new Set(['action', 'protectedGlobs', 'protected_globs', 'allowGlobs', 'allow_globs', 'note'])
    : new Set(['action'])
  const canonical = action === 'protect' ? ['action', 'protectedGlobs', 'allowGlobs', 'note'] : ['action']
  const unknown = Object.keys(rawArgs).filter(key => rawArgs[key] !== undefined && !allowed.has(key))
  if (unknown.length > 0) {
    throw new ToolArgsError([
      `practice: action="${action}" 不支持的参数字段 ${unknown.join(', ')}（可用：${canonical.join(', ')}）。`,
    ])
  }
}

/**
 * Parse and strictly validate `protect` action arguments for `avenlo_practice_boundary`.
 * @param rawArgs - Raw `protect` action arguments with optional camelCase/snake_case glob lists.
 * @returns Normalized `protectedGlobs`, optional `allowGlobs`, and optional `note`.
 */
export function parsePracticeProtectArgs(rawArgs: {
  readonly protectedGlobs?: readonly string[] | undefined
  readonly allowGlobs?: readonly string[] | undefined
  readonly note?: string | undefined
}): {
  readonly protectedGlobs: readonly string[]
  readonly allowGlobs?: readonly string[]
  readonly note?: string
} {
  const raw: Record<string, unknown> = { ...rawArgs }
  assertPracticeBoundaryKeys(raw, 'protect')
  const protectedGlobs = readStrictStringArray(raw, 'protectedGlobs', 'protected_globs') ?? []
  const allowGlobs = readStrictStringArray(raw, 'allowGlobs', 'allow_globs')
  return {
    protectedGlobs,
    ...pickDefined({ allowGlobs, note: rawArgs.note }),
  }
}
