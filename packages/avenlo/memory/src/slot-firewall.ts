/**
 * Pure 0-LLM deterministic tech-stack slot extractor, cached workspace manifest reader (P1),
 * P0 > P1 > P2 > P3 active slot profile resolver, and global-record recall firewall.
 * Strictly acyclic: imports only `node:fs`, `node:path`, `./internal-helpers.ts`, and `./types.ts`.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pickDefined, touchLruMap } from './internal-helpers.ts'
import type { MemoryRecord } from './types.ts'

/** Canonical technical stack slot dimensions enforced by the recall firewall. */
export const CANONICAL_TECH_SLOTS = ['language', 'framework', 'runtime', 'database', 'package_manager'] as const

/** Union of canonical technical stack slot names. */
export type CanonicalTechSlot = typeof CANONICAL_TECH_SLOTS[number]

/** Active normalized values for one slot together with their winning priority tier. */
export interface SlotValueSet {
  /** Normalized canonical values active for this slot. */
  readonly values: ReadonlySet<string>
  /** Highest-priority source that locked this slot (`P0_QUERY > P1_MANIFEST > P2_WORKSPACE_MEMORY`). */
  readonly source: 'P0_QUERY' | 'P1_MANIFEST' | 'P2_WORKSPACE_MEMORY'
}

/** Resolved active technical stack profile and explicit query mentions for the current turn. */
export interface ActiveSlotProfile {
  /** Winning slot locks per canonical slot dimension (`P0 > P1 > P2`). */
  readonly slots: ReadonlyMap<CanonicalTechSlot, SlotValueSet>
  /** All slot values explicitly mentioned or compared anywhere in the P0 query. */
  readonly mentionedValues: ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>>
}

/** Deterministic allow/suppress verdict emitted by {@link evaluateSlotFirewall}. */
export type SlotFirewallDecision =
  | {
    /** Allow the candidate record into passive recall or fresh core context. */
    readonly action: 'allow'
    /** Specific exemption or match reason. */
    readonly reason:
      | 'feedback-exempt'
      | 'non-global-scope'
      | 'no-slot-on-record'
      | 'no-active-lock'
      | 'slot-match'
      | 'explicitly-mentioned'
  }
  | {
    /** Suppress the conflicting global candidate record from passive recall and fresh core context. */
    readonly action: 'suppress'
    /** Conflicting canonical slot dimension. */
    readonly slot: CanonicalTechSlot
    /** Active locked values for the conflicting slot. */
    readonly activeValues: readonly string[]
    /** Conflicting values extracted from the suppressed global record. */
    readonly conflictingValues: readonly string[]
  }

/** Options controlling slot extraction mode and optional structured record metadata. */
export interface SlotExtractionOptions {
  /** Extraction mode: `'record'` strips negated assertions; `'query'` preserves all mentioned values. */
  readonly mode?: 'query' | 'record'
  /** Optional record topic string to inspect alongside `text`. */
  readonly topic?: string
  /** Optional record tags to inspect alongside `text`. */
  readonly tags?: readonly string[]
  /** Optional deterministic conflict slot key (`project:runtime:node`, etc.). */
  readonly slotKey?: string
}

/** Input parameters for {@link resolveActiveSlotProfile}. */
export interface ResolveActiveSlotProfileParams {
  /** Current user turn query text (P0). */
  readonly query?: string
  /** Attached local workspace root directory on disk (P1). */
  readonly workspaceRoot?: string
  /** Optional shared {@link WorkspaceManifestCache} instance. */
  readonly manifestCache?: WorkspaceManifestCache
  /** Active workspace-scoped records in the current view (P2). */
  readonly workspaceRecords?: readonly Pick<MemoryRecord, 'scope' | 'text' | 'topic' | 'tags' | 'slotKey'>[]
  /** Optional pre-aggregated P2 workspace slot map bypassing per-record extraction loops. */
  readonly precomputedWorkspaceSlots?: ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>>
}

const MAX_PACKAGE_JSON_BYTES = 64 * 1024
const DEFAULT_MANIFEST_CACHE_ENTRIES = 128
const DEFAULT_MANIFEST_CACHE_TTL_MS = 2000

interface SlotRule {
  readonly slot: CanonicalTechSlot
  readonly value: string
  readonly terms?: readonly string[]
  readonly forbidLeadingDot?: boolean
  readonly allowUnboundedTerms?: readonly string[]
  readonly phrases?: readonly string[]
  readonly dotNetPrefix?: boolean
}

const SLOT_RULES: readonly SlotRule[] = [
  // Language
  { slot: 'language', value: 'typescript', terms: ['typescript', 'tsconfig', 'ts'], forbidLeadingDot: true },
  { slot: 'language', value: 'javascript', terms: ['javascript', 'js'], forbidLeadingDot: true },
  { slot: 'language', value: 'rust', terms: ['rust', 'rustlang', 'rustc', 'rustup'] },
  {
    slot: 'language',
    value: 'cpp',
    terms: ['cpp', 'cmake', 'g++', 'clang++', 'clang-format', 'clang-tidy'],
    allowUnboundedTerms: ['c++'],
  },
  { slot: 'language', value: 'python', terms: ['python', 'python2', 'python3', 'cpython', 'pytest', 'py'], forbidLeadingDot: true },
  { slot: 'language', value: 'java', terms: ['java', 'jdk'] },
  { slot: 'language', value: 'csharp', terms: ['csharp', 'dotnet'], allowUnboundedTerms: ['c#'], dotNetPrefix: true },
  { slot: 'language', value: 'swift', terms: ['swift'] },
  { slot: 'language', value: 'kotlin', terms: ['kotlin'] },
  { slot: 'language', value: 'dart', terms: ['dart'] },

  // Framework
  { slot: 'framework', value: 'react', terms: ['react'] },
  { slot: 'framework', value: 'vue', terms: ['vue', 'vuejs', 'vue.js'] },
  { slot: 'framework', value: 'nextjs', terms: ['nextjs', 'next.js'] },
  { slot: 'framework', value: 'nuxt', terms: ['nuxt', 'nuxtjs', 'nuxt.js'] },
  { slot: 'framework', value: 'svelte', terms: ['svelte', 'sveltekit'] },
  { slot: 'framework', value: 'angular', terms: ['angular'] },
  { slot: 'framework', value: 'express', terms: ['express', 'expressjs', 'express.js'] },
  { slot: 'framework', value: 'fastify', terms: ['fastify'] },
  { slot: 'framework', value: 'hono', terms: ['hono'] },
  { slot: 'framework', value: 'nestjs', terms: ['nestjs', 'nest.js'] },
  { slot: 'framework', value: 'axum', terms: ['axum'] },
  { slot: 'framework', value: 'actix', terms: ['actix', 'actix-web'] },
  { slot: 'framework', value: 'rocket', terms: ['rocket'] },
  { slot: 'framework', value: 'django', terms: ['django'] },
  { slot: 'framework', value: 'flask', terms: ['flask'] },
  { slot: 'framework', value: 'fastapi', terms: ['fastapi'] },
  { slot: 'framework', value: 'gin', terms: ['gin'] },
  { slot: 'framework', value: 'spring', terms: ['spring', 'springboot'] },
  { slot: 'framework', value: 'flutter', terms: ['flutter'] },
  { slot: 'framework', value: 'electron', terms: ['electron'] },

  // Runtime
  { slot: 'runtime', value: 'node', terms: ['node.js', 'nodejs', 'node'] },
  { slot: 'runtime', value: 'deno', terms: ['deno'] },
  { slot: 'runtime', value: 'tokio', terms: ['tokio'] },
  { slot: 'runtime', value: 'jvm', terms: ['jvm'] },
  { slot: 'runtime', value: 'cpython', terms: ['cpython'] },
  { slot: 'runtime', value: 'wasm', terms: ['wasm', 'webassembly'] },
  { slot: 'runtime', value: 'browser', terms: ['browser'], phrases: ['浏览器环境', '浏览器运行时'] },

  // Database
  { slot: 'database', value: 'postgresql', terms: ['postgres', 'postgresql'] },
  { slot: 'database', value: 'mysql', terms: ['mysql', 'mariadb'] },
  { slot: 'database', value: 'sqlite', terms: ['sqlite', 'sqlite3'] },
  { slot: 'database', value: 'mongodb', terms: ['mongo', 'mongodb'] },
  { slot: 'database', value: 'redis', terms: ['redis'] },
  { slot: 'database', value: 'duckdb', terms: ['duckdb'] },
  { slot: 'database', value: 'clickhouse', terms: ['clickhouse'] },

  // Package Manager
  { slot: 'package_manager', value: 'pnpm', terms: ['pnpm'] },
  { slot: 'package_manager', value: 'npm', terms: ['npm'] },
  { slot: 'package_manager', value: 'yarn', terms: ['yarn'] },
  { slot: 'package_manager', value: 'cargo', terms: ['cargo'] },
  { slot: 'package_manager', value: 'uv', terms: ['uv'] },
  { slot: 'package_manager', value: 'poetry', terms: ['poetry'] },
  { slot: 'package_manager', value: 'pip', terms: ['pip', 'pip3'] },
  { slot: 'package_manager', value: 'go-mod', terms: ['go.mod', 'go mod'] },
  { slot: 'package_manager', value: 'maven', terms: ['maven', 'mvn'] },
  { slot: 'package_manager', value: 'gradle', terms: ['gradle'] },
  { slot: 'package_manager', value: 'vcpkg', terms: ['vcpkg'] },
  { slot: 'package_manager', value: 'conan', terms: ['conan'] },
]

const WS_RUN_RE = /\s+/gu

function isAsciiWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122) || code === 95
}

function isTechIdentCode(code: number): boolean {
  return isAsciiWordCode(code) || code === 45
}

function isCLangBoundaryCode(code: number): boolean {
  return isTechIdentCode(code) || code === 43 || code === 35
}

function hasBoundedTerm(
  lowerText: string,
  term: string,
  options?: { readonly forbidLeadingDot?: boolean; readonly mode?: 'tech' | 'word' | 'clang' },
): boolean {
  const mode = options?.mode ?? 'tech'
  const isBoundary = mode === 'word' ? isAsciiWordCode : mode === 'clang' ? isCLangBoundaryCode : isTechIdentCode
  const forbidDot = options?.forbidLeadingDot === true
  let pos = 0
  while (pos <= lowerText.length - term.length) {
    const idx = lowerText.indexOf(term, pos)
    if (idx < 0) return false
    const before = idx > 0 ? lowerText.charCodeAt(idx - 1) : -1
    const afterIdx = idx + term.length
    const after = afterIdx < lowerText.length ? lowerText.charCodeAt(afterIdx) : -1
    const leftOk = before === -1 || (!isBoundary(before) && (!forbidDot || before !== 46))
    const rightOk = after === -1 || !isBoundary(after)
    if (leftOk && rightOk) return true
    pos = idx + 1
  }
  return false
}

function hasDotNetPrefix(lowerText: string): boolean {
  let pos = 0
  while (pos <= lowerText.length - 4) {
    const idx = lowerText.indexOf('.net', pos)
    if (idx < 0) return false
    const before = idx > 0 ? lowerText.charCodeAt(idx - 1) : -1
    const afterIdx = idx + 4
    const after = afterIdx < lowerText.length ? lowerText.charCodeAt(afterIdx) : -1
    const leftNonWord = before === -1 || !isAsciiWordCode(before)
    const rightOk = after === -1 || !isTechIdentCode(after)
    if (leftNonWord && rightOk) return true
    pos = idx + 1
  }
  return false
}

function matchesSlotRule(lowerText: string, collapsedLower: string, rule: SlotRule): boolean {
  if (rule.allowUnboundedTerms?.some(term => lowerText.includes(term)) === true) return true
  if (rule.phrases?.some(phrase => lowerText.includes(phrase)) === true) return true
  if (rule.dotNetPrefix === true && hasDotNetPrefix(lowerText)) return true
  if (rule.terms === undefined) return false
  for (const term of rule.terms) {
    const haystack = term.includes(' ') ? collapsedLower : lowerText
    if (hasBoundedTerm(haystack, term, { forbidLeadingDot: rule.forbidLeadingDot === true })) return true
  }
  return false
}

function hasExplicitCLangPhrase(collapsedLower: string): boolean {
  for (const phrase of ['c语言', 'c 语言'] as const) {
    let pos = 0
    while (pos <= collapsedLower.length - phrase.length) {
      const idx = collapsedLower.indexOf(phrase, pos)
      if (idx < 0) break
      const before = idx > 0 ? collapsedLower.charCodeAt(idx - 1) : -1
      if (before === -1 || !isCLangBoundaryCode(before)) return true
      pos = idx + 1
    }
  }
  return false
}

const GO_LANG_RE = new RegExp(
  String.raw`(?:(?<![a-z0-9_-])golang(?![a-z0-9_-])|go语言`
  + String.raw`|(?<![a-z0-9_-])go(?=\s*(?:mod|build|test|run|fmt|vet|get|install|语言|代码|项目|服务|编译器))`
  + String.raw`|(?:使用|改用|换成|转成|重写成?|用)\s*go(?![a-z0-9_-]))`,
  'iu',
)

const C_LANG_CONTEXT_WORDS = ['gcc', 'clang', 'c code', 'c compiler', 'libc', 'makefile', 'c89', 'c99', 'c11', 'c17', 'malloc'] as const
const PKG_MGR_ONLY_HINTS = ['包管理器', 'package manager'] as const
const NEGATION_OR_MIGRATION_HINTS = [
  '从', '把', '将', '禁', '切', '勿', '停', '弃', '避', '不', '别',
  'never', 'not', 'avoid', 'stop', 'deprecat', 'forbid', 'ban', 'migrat', 'switch', 'move', 'replac', 'instead', 'rather',
] as const

const ZH_MIGRATION_FROM_RE = new RegExp(
  String.raw`(?:从\s*[^，,。；;！!？?\n]{1,32}?\s*(?:迁移到|迁移至|切换到|切换至|改用|改为|换成|换为|替换为|替换成|更换为|转为|转成)`
  + String.raw`|(?:把|将)\s*[^，,。；;！!？?\n]{1,32}?\s*(?:换成|换为|替换为|替换成|改成|改为))`,
  'giu',
)
const EN_MIGRATION_FROM_RE = /\b(?:migrated?|switched|moved)\s+from\s+[^,.;!?\n]{1,32}?\s+to\b/giu
const EN_REPLACE_WITH_RE = /\breplace(?:d|s|ing)?\s+[^,.;!?\n]{1,32}?\s+with\b/giu
const EN_INSTEAD_OF_RE = /\b(?:instead\s+of|rather\s+than)\s+[^,.;!?\n]{1,32}/giu

const ZH_NEGATED_PHRASE_RE = new RegExp(
  String.raw`(?:禁止|严禁|切勿|切忌|勿用|禁用|停用|弃用|`
  + String.raw`(?:避免|不要|别|不能|不再|暂不|不用|不使用|不建议|不推荐)`
  + String.raw`(?:再|继续|直接|随便|轻易)?(?:使用|用|采用|引入|依赖|选择|安装)?)`
  + String.raw`\s*(?:(?!(?:转?而|而是|但是?|改用|改为|换用|换成|统一使用|迁移到))[^，,。；;！!？?\n]){0,24}`,
  'giu',
)

const EN_NEGATED_PHRASE_RE = new RegExp(
  String.raw`\b(?:never\s+use|do\s+not\s+use|don't\s+use|avoid(?:\s+using)?|stop\s+using`
  + String.raw`|deprecated?|forbid(?:den)?|ban(?:ned)?|do\s+not\s+install|never\s+install)`
  + String.raw`\s+(?:(?!\b(?:instead|rather|use|switch|migrate)\b)[^,.;!?\n]){0,28}`,
  'giu',
)

const FULLWIDTH_OR_COMPAT_SLOT_RE = /[\uFF00-\uFFEF\u3000\u00A0\u2000-\u206F]/u

function stripNegatedRecordMentions(text: string): string {
  const lower = text.toLowerCase()
  if (!NEGATION_OR_MIGRATION_HINTS.some(hint => lower.includes(hint))) return text
  return text
    .replace(ZH_MIGRATION_FROM_RE, ' ')
    .replace(EN_MIGRATION_FROM_RE, ' ')
    .replace(EN_REPLACE_WITH_RE, ' ')
    .replace(EN_INSTEAD_OF_RE, ' ')
    .replace(ZH_NEGATED_PHRASE_RE, ' ')
    .replace(EN_NEGATED_PHRASE_RE, ' ')
}

function addSlotValue(
  target: Map<CanonicalTechSlot, Set<string>>,
  slot: CanonicalTechSlot,
  value: string,
): void {
  let set = target.get(slot)
  if (set === undefined) {
    set = new Set<string>()
    target.set(slot, set)
  }
  set.add(value)
}

function mergeSlotMaps(
  target: Map<CanonicalTechSlot, Set<string>>,
  source: ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>>,
): void {
  for (const [slot, values] of source.entries()) {
    for (const value of values) {
      addSlotValue(target, slot, value)
    }
  }
}

const MAX_EXTRACT_SLOTS_CACHE = 8192
const extractSlotsCache = new Map<string, ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>>>()

function buildExtractSlotsCacheKey(
  text: string,
  mode: 'query' | 'record',
  topic: string,
  tags: readonly string[] | undefined,
  slotKey: string,
): string {
  let normalizedTagsKey = ''
  if (tags !== undefined && tags.length > 0) {
    const parts: string[] = []
    for (const tag of tags) {
      if (tag.trim().length > 0) {
        parts.push(`${tag.length}:${tag}`)
      }
    }
    if (parts.length > 0) {
      normalizedTagsKey = parts.join(',')
    }
  }
  return `${mode}|${text.length}:${text}|${topic.length}:${topic}|${normalizedTagsKey}|${slotKey.length}:${slotKey}`
}

function cloneSlotMap(
  source: ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>>,
): Map<CanonicalTechSlot, Set<string>> {
  const copy = new Map<CanonicalTechSlot, Set<string>>()
  for (const [slot, values] of source.entries()) {
    copy.set(slot, new Set(values))
  }
  return copy
}

function computeSlotsFromText(
  text: string,
  options: SlotExtractionOptions | undefined,
  mode: 'query' | 'record',
): Map<CanonicalTechSlot, Set<string>> {
  const rawCombined = [
    text,
    options?.topic ?? '',
    ...(options?.tags ?? []),
  ].filter(part => part.trim().length > 0).join(' ')
  const normalized = FULLWIDTH_OR_COMPAT_SLOT_RE.test(rawCombined) ? rawCombined.normalize('NFKC') : rawCombined
  const effectiveText = mode === 'record' ? stripNegatedRecordMentions(normalized) : normalized
  const lowerText = effectiveText.toLowerCase()
  const collapsedLower = lowerText.replace(WS_RUN_RE, ' ')
  const result = new Map<CanonicalTechSlot, Set<string>>()

  for (const rule of SLOT_RULES) {
    if (matchesSlotRule(lowerText, collapsedLower, rule)) {
      addSlotValue(result, rule.slot, rule.value)
    }
  }

  if (GO_LANG_RE.test(effectiveText)) {
    addSlotValue(result, 'language', 'go')
  }

  if (
    hasExplicitCLangPhrase(collapsedLower)
    || (
      hasBoundedTerm(lowerText, 'c', { mode: 'clang' })
      && (lowerText.includes('指针') || C_LANG_CONTEXT_WORDS.some(word => hasBoundedTerm(collapsedLower, word, { mode: 'word' })))
    )
  ) {
    addSlotValue(result, 'language', 'c')
  }

  if (hasBoundedTerm(lowerText, 'bun')) {
    addSlotValue(result, 'package_manager', 'bun')
    if (!PKG_MGR_ONLY_HINTS.some(hint => collapsedLower.includes(hint))) {
      addSlotValue(result, 'runtime', 'bun')
    }
  }

  // Inspect explicit runtime suffix on deterministic slot keys like `project:runtime:python`.
  if (options?.slotKey !== undefined) {
    const runtimeMatch = /^project:runtime:([a-z0-9_-]+)$/iu.exec(options.slotKey.trim())
    const rt = runtimeMatch?.[1]?.toLowerCase()
    if (rt === 'node' || rt === 'deno' || rt === 'bun') {
      addSlotValue(result, 'runtime', rt)
    } else if (rt === 'python' || rt === 'java' || rt === 'go' || rt === 'rust') {
      addSlotValue(result, 'language', rt)
    }
  }

  // Infer Rust from `cargo` only when no explicit language was extracted.
  const langs = result.get('language')
  const pkgMgrs = result.get('package_manager')
  if ((langs === undefined || langs.size === 0) && pkgMgrs?.has('cargo') === true) {
    addSlotValue(result, 'language', 'rust')
  }
  if ((langs === undefined || langs.size === 0) && pkgMgrs?.has('go-mod') === true) {
    addSlotValue(result, 'language', 'go')
  }

  return result
}

function extractSlotsFromTextCachedReadonly(
  text: string,
  options?: SlotExtractionOptions,
): ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>> {
  const mode = options?.mode ?? 'record'
  const topic = options?.topic ?? ''
  const slotKey = options?.slotKey ?? ''
  const cacheKey = buildExtractSlotsCacheKey(text, mode, topic, options?.tags, slotKey)
  const cached = extractSlotsCache.get(cacheKey)
  if (cached !== undefined) {
    touchLruMap(extractSlotsCache, cacheKey, cached, MAX_EXTRACT_SLOTS_CACHE)
    return cached
  }
  const computed = computeSlotsFromText(text, options, mode)
  touchLruMap(extractSlotsCache, cacheKey, computed, MAX_EXTRACT_SLOTS_CACHE)
  return computed
}

/** Deterministically extract normalized canonical technical stack slots from text, topic, tags, and `slotKey`. */
export function extractSlotsFromText(
  text: string, options?: SlotExtractionOptions,
): ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>> {
  return cloneSlotMap(extractSlotsFromTextCachedReadonly(text, options))
}

/** Compute readonly slot extraction directly without defensive copying for `WeakMap` coordinator caches. */
export function extractSlotsFromTextReadonly(
  text: string, options?: SlotExtractionOptions,
): ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>> {
  return extractSlotsFromTextCachedReadonly(text, options)
}

interface ManifestCacheEntry {
  readonly slots: ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>>
  checkedAtMs: number
  readonly dirMtimeMs: number
  readonly pkgMtimeMs: number | undefined
}

function readPackageJsonObject(pkgPath: string): Record<string, unknown> | undefined {
  try {
    const st = statSync(pkgPath)
    if (!st.isFile() || st.size > MAX_PACKAGE_JSON_BYTES) return undefined
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

function inspectWorkspaceManifests(workspaceRoot: string): ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>> {
  const slots = new Map<CanonicalTechSlot, Set<string>>()

  if (existsSync(join(workspaceRoot, 'Cargo.toml'))) {
    addSlotValue(slots, 'language', 'rust')
    addSlotValue(slots, 'package_manager', 'cargo')
  }

  const hasTsConfig = existsSync(join(workspaceRoot, 'tsconfig.json'))
  if (hasTsConfig) {
    addSlotValue(slots, 'language', 'typescript')
  }

  const hasDenoConfig = existsSync(join(workspaceRoot, 'deno.json')) || existsSync(join(workspaceRoot, 'deno.jsonc'))
  if (hasDenoConfig) {
    addSlotValue(slots, 'runtime', 'deno')
    addSlotValue(slots, 'language', 'typescript')
  }

  const pkgPath = join(workspaceRoot, 'package.json')
  if (existsSync(pkgPath)) {
    const pkg = readPackageJsonObject(pkgPath)
    const deps = new Set<string>()
    if (pkg !== undefined) {
      for (const field of ['dependencies', 'devDependencies'] as const) {
        const group = pkg[field]
        if (typeof group === 'object' && group !== null && !Array.isArray(group)) {
          for (const depName of Object.keys(group)) {
            deps.add(depName.toLowerCase())
          }
        }
      }
      const pmRaw = pkg['packageManager']
      if (typeof pmRaw === 'string') {
        const pmName = pmRaw.split('@')[0]?.trim().toLowerCase()
        if (pmName === 'pnpm' || pmName === 'npm' || pmName === 'yarn' || pmName === 'bun') {
          addSlotValue(slots, 'package_manager', pmName)
        }
      }
    }

    if (existsSync(join(workspaceRoot, 'pnpm-lock.yaml'))) addSlotValue(slots, 'package_manager', 'pnpm')
    if (existsSync(join(workspaceRoot, 'yarn.lock'))) addSlotValue(slots, 'package_manager', 'yarn')
    if (existsSync(join(workspaceRoot, 'bun.lock')) || existsSync(join(workspaceRoot, 'bun.lockb'))) {
      addSlotValue(slots, 'package_manager', 'bun')
    }
    if (existsSync(join(workspaceRoot, 'package-lock.json'))) addSlotValue(slots, 'package_manager', 'npm')

    if (deps.has('typescript')) {
      addSlotValue(slots, 'language', 'typescript')
    } else if (!hasTsConfig && !hasDenoConfig) {
      addSlotValue(slots, 'language', 'javascript')
    }

    const pkgManagers = slots.get('package_manager')
    const usesBun = pkgManagers?.has('bun') === true || deps.has('bun-types') || deps.has('@types/bun')
    if (usesBun) {
      addSlotValue(slots, 'runtime', 'bun')
    } else if (!hasDenoConfig) {
      addSlotValue(slots, 'runtime', 'node')
    }

    const frameworkDepMap: ReadonlyArray<readonly [string, string]> = [
      ['react', 'react'], ['vue', 'vue'], ['next', 'nextjs'], ['nuxt', 'nuxt'],
      ['svelte', 'svelte'], ['@angular/core', 'angular'], ['hono', 'hono'], ['express', 'express'],
      ['fastify', 'fastify'], ['@nestjs/core', 'nestjs'], ['electron', 'electron'],
    ]
    for (const [depKey, fwName] of frameworkDepMap) {
      if (deps.has(depKey)) addSlotValue(slots, 'framework', fwName)
    }
  }

  if (existsSync(join(workspaceRoot, 'pyproject.toml')) || existsSync(join(workspaceRoot, 'requirements.txt'))) {
    addSlotValue(slots, 'language', 'python')
    if (existsSync(join(workspaceRoot, 'uv.lock'))) addSlotValue(slots, 'package_manager', 'uv')
    else if (existsSync(join(workspaceRoot, 'poetry.lock'))) addSlotValue(slots, 'package_manager', 'poetry')
    else addSlotValue(slots, 'package_manager', 'pip')
  }
  if (existsSync(join(workspaceRoot, 'go.mod'))) {
    addSlotValue(slots, 'language', 'go')
    addSlotValue(slots, 'package_manager', 'go-mod')
  }
  if (existsSync(join(workspaceRoot, 'CMakeLists.txt')) || existsSync(join(workspaceRoot, 'meson.build'))) {
    addSlotValue(slots, 'language', 'cpp')
  }
  if (existsSync(join(workspaceRoot, 'vcpkg.json'))) {
    addSlotValue(slots, 'language', 'cpp')
    addSlotValue(slots, 'package_manager', 'vcpkg')
  }
  if (existsSync(join(workspaceRoot, 'conanfile.txt')) || existsSync(join(workspaceRoot, 'conanfile.py'))) {
    addSlotValue(slots, 'language', 'cpp')
    addSlotValue(slots, 'package_manager', 'conan')
  }
  if (existsSync(join(workspaceRoot, 'pom.xml'))) {
    addSlotValue(slots, 'language', 'java')
    addSlotValue(slots, 'package_manager', 'maven')
  }
  if (existsSync(join(workspaceRoot, 'build.gradle')) || existsSync(join(workspaceRoot, 'build.gradle.kts'))) {
    addSlotValue(slots, 'language', 'java')
    addSlotValue(slots, 'package_manager', 'gradle')
  }

  return slots
}

/**
 * Bounded LRU + TTL + `mtimeMs`-invalidated cache for P1 workspace manifest stack detection.
 * Serves cached slots directly while within `ttlMs` to avoid hot-path `statSync` syscalls,
 * and re-validates `workspaceRoot` / `package.json` `mtimeMs` once `ttlMs` elapses.
 */
export class WorkspaceManifestCache {
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly entries = new Map<string, ManifestCacheEntry>()

  /**
   * Construct a bounded manifest cache with optional capacity and TTL overrides.
   * @param options - Optional cache capacity (`maxEntries >= 1`) and TTL (`ttlMs >= 0`).
   */
  constructor(options?: { readonly maxEntries?: number; readonly ttlMs?: number }) {
    const rawEntries = options?.maxEntries
    this.maxEntries = rawEntries !== undefined && Number.isFinite(rawEntries)
      ? Math.max(1, Math.trunc(rawEntries))
      : DEFAULT_MANIFEST_CACHE_ENTRIES
    const rawTtl = options?.ttlMs
    this.ttlMs = rawTtl !== undefined && Number.isFinite(rawTtl)
      ? Math.max(0, rawTtl)
      : DEFAULT_MANIFEST_CACHE_TTL_MS
  }

  /**
   * Resolve P1 canonical tech-stack slots from root manifests in `workspaceRoot`.
   * Returns an empty map cleanly when `workspaceRoot` is omitted or does not exist.
   * @param workspaceRoot - Absolute or relative path to the attached workspace root.
   * @param nowMs - Optional current timestamp in milliseconds for deterministic TTL checks.
   * @returns Read-only map of slots detected from workspace manifests on disk.
   */
  getSlots(
    workspaceRoot: string | undefined,
    nowMs = Date.now(),
  ): ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>> {
    if (workspaceRoot === undefined || workspaceRoot.trim().length === 0) {
      return new Map()
    }
    const resolvedRoot = resolve(workspaceRoot)
    const cached = this.entries.get(resolvedRoot)
    if (cached !== undefined && this.ttlMs > 0 && nowMs - cached.checkedAtMs < this.ttlMs) {
      touchLruMap(this.entries, resolvedRoot, cached, this.maxEntries)
      return cached.slots
    }

    let dirMtimeMs: number
    try {
      const dirStat = statSync(resolvedRoot)
      if (!dirStat.isDirectory()) return new Map()
      dirMtimeMs = dirStat.mtimeMs
    } catch {
      this.entries.delete(resolvedRoot)
      return new Map()
    }

    const pkgPath = join(resolvedRoot, 'package.json')
    let pkgMtimeMs: number | undefined
    try {
      const pkgStat = statSync(pkgPath)
      if (pkgStat.isFile()) pkgMtimeMs = pkgStat.mtimeMs
    } catch {
      pkgMtimeMs = undefined
    }

    if (cached !== undefined && cached.dirMtimeMs === dirMtimeMs && cached.pkgMtimeMs === pkgMtimeMs) {
      cached.checkedAtMs = nowMs
      touchLruMap(this.entries, resolvedRoot, cached, this.maxEntries)
      return cached.slots
    }
    const slots = inspectWorkspaceManifests(resolvedRoot)
    touchLruMap(this.entries, resolvedRoot, { slots, checkedAtMs: nowMs, dirMtimeMs, pkgMtimeMs }, this.maxEntries)
    return slots
  }

  /**
   * Invalidate a specific workspace root entry or clear the entire manifest cache.
   * @param workspaceRoot - Optional workspace root to evict; clears all entries when omitted.
   */
  invalidate(workspaceRoot?: string): void {
    if (workspaceRoot === undefined) {
      this.entries.clear()
      return
    }
    this.entries.delete(resolve(workspaceRoot))
  }

  /** Clear all cached workspace manifest entries. */
  clear(): void {
    this.entries.clear()
  }
}

const defaultManifestCache = new WorkspaceManifestCache()

/**
 * Resolve the active canonical tech-stack profile enforcing strict `P0 > P1 > P2 > P3` precedence:
 * - P0 (`query`): non-negated slot mentions lock slots; all query mentions enter `mentionedValues`.
 * - P1 (`workspaceRoot`): manifest files on disk lock slots not already locked by P0.
 * - P2 (`workspaceRecords`): active `workspace`-scoped records lock remaining unlocked slots.
 * - P3: remaining slots remain unlocked.
 * @param params - Query text, workspace root, optional manifest cache, and workspace records.
 * @returns Resolved {@link ActiveSlotProfile}.
 */
export function resolveActiveSlotProfile(params: ResolveActiveSlotProfileParams): ActiveSlotProfile {
  const slots = new Map<CanonicalTechSlot, SlotValueSet>()
  const mentionedValues = new Map<CanonicalTechSlot, ReadonlySet<string>>()

  // P0: Current user query
  const queryText = params.query?.trim() ?? ''
  if (queryText.length > 0) {
    const allQueryMentions = extractSlotsFromTextCachedReadonly(queryText, { mode: 'query' })
    for (const [slot, values] of allQueryMentions.entries()) {
      if (values.size > 0) mentionedValues.set(slot, values)
    }
    const positiveQuerySlots = extractSlotsFromTextCachedReadonly(queryText, { mode: 'record' })
    for (const [slot, values] of positiveQuerySlots.entries()) {
      if (values.size > 0) {
        slots.set(slot, { values, source: 'P0_QUERY' })
      }
    }
  }

  // P1: Workspace manifests on disk
  if (params.workspaceRoot !== undefined) {
    const cache = params.manifestCache ?? defaultManifestCache
    const manifestSlots = cache.getSlots(params.workspaceRoot)
    for (const [slot, values] of manifestSlots.entries()) {
      if (!slots.has(slot) && values.size > 0) {
        slots.set(slot, { values, source: 'P1_MANIFEST' })
      }
    }
  }

  // P2: Active workspace-scoped records in current view
  if (params.precomputedWorkspaceSlots !== undefined) {
    for (const [slot, values] of params.precomputedWorkspaceSlots.entries()) {
      if (!slots.has(slot) && values.size > 0) {
        slots.set(slot, { values, source: 'P2_WORKSPACE_MEMORY' })
      }
    }
  } else if (params.workspaceRecords !== undefined && params.workspaceRecords.length > 0) {
    const wsAggregated = new Map<CanonicalTechSlot, Set<string>>()
    for (const record of params.workspaceRecords) {
      if (record.scope.kind !== 'workspace') continue
      const extracted = extractSlotsFromTextCachedReadonly(record.text, {
        mode: 'record', ...pickDefined({ topic: record.topic, tags: record.tags, slotKey: record.slotKey }),
      })
      mergeSlotMaps(wsAggregated, extracted)
    }
    for (const [slot, values] of wsAggregated.entries()) {
      if (!slots.has(slot) && values.size > 0) {
        slots.set(slot, { values, source: 'P2_WORKSPACE_MEMORY' })
      }
    }
  }

  return { slots, mentionedValues }
}

const FEEDBACK_CONCESSION_ZH = ['哪怕', '即使', '就算', '无论', '不管'] as const
const FEEDBACK_CONCESSION_EN = ['even when', 'even if', 'regardless of', 'no matter'] as const
const WORKSPACE_INTEROP_EN = ['ffi', 'bindgen', 'jni', 'cgo', 'napi', 'abi', 'interop'] as const

function hasFeedbackConcessionClause(text: string): boolean {
  const lower = text.toLowerCase()
  if (FEEDBACK_CONCESSION_ZH.some(phrase => lower.includes(phrase))) return true
  const collapsed = lower.replace(WS_RUN_RE, ' ')
  return FEEDBACK_CONCESSION_EN.some(phrase => hasBoundedTerm(collapsed, phrase, { mode: 'word' }))
}

function hasWorkspaceInteropExempt(text: string): boolean {
  const lower = text.toLowerCase()
  return lower.includes('绑定') || WORKSPACE_INTEROP_EN.some(term => hasBoundedTerm(lower, term, { mode: 'word' }))
}

function referencesActiveProfileStack(
  recordSlots: ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>>,
  activeProfile: ActiveSlotProfile,
): boolean {
  for (const slot of CANONICAL_TECH_SLOTS) {
    const recordValues = recordSlots.get(slot)
    if (recordValues === undefined || recordValues.size === 0) continue
    const active = activeProfile.slots.get(slot)
    if (active === undefined || active.values.size === 0) continue
    for (const val of recordValues) {
      if (active.values.has(val)) return true
    }
  }
  return false
}

/**
 * Evaluate whether a candidate memory record may enter passive `<recalled_memory>` or fresh `<core_memory>`.
 * Stack-bound `feedback` records (`domain === 'project'` or `slotKey !== undefined` with extracted slots) are subject
 * to firewall suppression; a concession clause (`哪怕`/`even if`/etc.) only grants `feedback-exempt` when the record
 * explicitly references at least one active stack value from the current workspace profile.
 * @param record - Candidate memory record slice.
 * @param activeProfile - Resolved active technical stack profile (`P0 > P1 > P2 > P3`).
 * @returns Deterministic {@link SlotFirewallDecision}.
 */
export function evaluateSlotFirewall(
  record: Pick<MemoryRecord, 'kind' | 'scope' | 'text' | 'topic' | 'tags' | 'slotKey' | 'domain'>,
  activeProfile: ActiveSlotProfile,
): SlotFirewallDecision {
  const isFeedback = record.kind === 'feedback'
  const isWorkspaceScope = record.scope.kind === 'workspace'
  if (record.scope.kind !== 'global' && !isWorkspaceScope) {
    return isFeedback ? { action: 'allow', reason: 'feedback-exempt' } : { action: 'allow', reason: 'non-global-scope' }
  }
  if (activeProfile.slots.size === 0) {
    return isFeedback
      ? { action: 'allow', reason: 'feedback-exempt' }
      : { action: 'allow', reason: isWorkspaceScope ? 'non-global-scope' : 'no-active-lock' }
  }
  if (isFeedback && record.domain !== 'project' && record.slotKey === undefined) {
    return { action: 'allow', reason: 'feedback-exempt' }
  }
  const recordSlots = extractSlotsFromTextCachedReadonly(record.text, {
    mode: 'record', ...pickDefined({ topic: record.topic, tags: record.tags, slotKey: record.slotKey }),
  })
  if (recordSlots.size === 0) {
    return isFeedback
      ? { action: 'allow', reason: 'feedback-exempt' }
      : { action: 'allow', reason: isWorkspaceScope ? 'non-global-scope' : 'no-slot-on-record' }
  }
  if (
    isFeedback
    && hasFeedbackConcessionClause(record.text)
    && referencesActiveProfileStack(recordSlots, activeProfile)
  ) {
    return { action: 'allow', reason: 'feedback-exempt' }
  }

  let hasActiveLockForSlot = false
  let anyMatchedActive = false
  let anyMatchedMentioned = false
  const wsInteropExempt = isWorkspaceScope && hasWorkspaceInteropExempt(record.text)

  for (const slot of CANONICAL_TECH_SLOTS) {
    const recordValues = recordSlots.get(slot)
    if (recordValues === undefined || recordValues.size === 0) continue
    const active = activeProfile.slots.get(slot)
    if (active === undefined || active.values.size === 0) continue
    // Workspace-scoped memories are only overridden by live P1 disk manifests (never by sibling P2 memories).
    if (isWorkspaceScope && active.source !== 'P1_MANIFEST') continue
    if (wsInteropExempt && slot === 'language') continue
    hasActiveLockForSlot = true

    const mentioned = activeProfile.mentionedValues.get(slot)
    let matchedActive = false
    let matchedMentioned = false
    for (const val of recordValues) {
      if (active.values.has(val)) {
        matchedActive = true
      } else if (mentioned?.has(val) === true) {
        matchedMentioned = true
      }
    }
    if (!matchedActive && !matchedMentioned) {
      return {
        action: 'suppress',
        slot,
        activeValues: [...active.values].sort(),
        conflictingValues: [...recordValues].sort(),
      }
    }
    if (matchedActive) anyMatchedActive = true
    if (matchedMentioned) anyMatchedMentioned = true
  }

  if (isWorkspaceScope) {
    return isFeedback ? { action: 'allow', reason: 'feedback-exempt' } : { action: 'allow', reason: 'non-global-scope' }
  }
  if (!hasActiveLockForSlot) {
    return { action: 'allow', reason: 'no-active-lock' }
  }
  if (anyMatchedMentioned && !anyMatchedActive) {
    return { action: 'allow', reason: 'explicitly-mentioned' }
  }
  return { action: 'allow', reason: 'slot-match' }
}

/**
 * Produce a deterministic cache key string representing an {@link ActiveSlotProfile}.
 * Suitable for invalidating Turn-1 fresh `<core_memory>` caches when active stack locks change.
 * @param profile - Resolved active slot profile.
 * @returns Canonical serialized key string.
 */
export function formatActiveSlotProfileKey(profile: ActiveSlotProfile): string {
  const slotParts: string[] = []
  for (const slot of CANONICAL_TECH_SLOTS) {
    const entry = profile.slots.get(slot)
    const mentioned = profile.mentionedValues.get(slot)
    const activeStr = entry !== undefined ? `${entry.source}:${[...entry.values].sort().join(',')}` : ''
    const mentionStr = mentioned !== undefined && mentioned.size > 0 ? [...mentioned].sort().join(',') : ''
    if (activeStr.length > 0 || mentionStr.length > 0) {
      slotParts.push(`${slot}=${activeStr}~${mentionStr}`)
    }
  }
  return slotParts.join('|')
}
