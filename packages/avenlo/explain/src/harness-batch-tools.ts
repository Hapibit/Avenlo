/**
 * Windows-native, strictly read-only batch exploration tools for `@deepseek-ai/dsh-avenlo-explain`:
 * `avenlo_batch_read`, `avenlo_batch_search`, and `avenlo_code_outline`.
 * @module @deepseek-ai/dsh-avenlo-explain/harness-batch-tools
 */

import type { Dirent, Stats } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, extname, join, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { truncateUtf8Bytes } from './readonly-ptc.ts'

/** Wire tool name for batched multi-file / line-range workspace reads. */
export const BATCH_READ_TOOL_NAME = 'avenlo_batch_read'
/** Wire tool name for parallel read-only text/regex/glob workspace searches. */
export const BATCH_SEARCH_TOOL_NAME = 'avenlo_batch_search'
/** Wire tool name for fast zero-LLM structural symbol and heading outlines. */
export const CODE_OUTLINE_TOOL_NAME = 'avenlo_code_outline'
/** Complete tuple of read-only harness batch exploration tool names. */
export const HARNESS_BATCH_TOOL_NAMES = [BATCH_READ_TOOL_NAME, BATCH_SEARCH_TOOL_NAME, CODE_OUTLINE_TOOL_NAME] as const

const MIN_OUT_BYTES = 1_024
const BINARY_PROBE_BYTES = 4_096
const READ_LIMITS = { maxItems: 12, defBytes: 32_768, maxBytes: 49_152, maxFileBytes: 2 * 1024 * 1024 }
const SEARCH_LIMITS = {
  maxItems: 8, defBytes: 24_576, maxBytes: 32_768, maxFiles: 4_000,
  maxFileBytes: 1024 * 1024, maxPatLen: 256, defHits: 30, maxHits: 200, maxLineChars: 300,
}
const OUTLINE_LIMITS = { maxItems: 10, defBytes: 20_480, maxBytes: 32_768, maxFileBytes: 1024 * 1024 }

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'lib', 'build', 'coverage', '.next', '.cache'])
const SKIP_LOCKS = new Set(['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock'])
const JS_CTRL = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'throw', 'new',
  'typeof', 'delete', 'void', 'else', 'do', 'try', 'super', 'import', 'await',
])
const TS_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'])

const WIN_NT_PREFIX_RE = /^(?:[\\/]\?\?(?:[\\/]|$)|[\\/]{2}[?.](?:[\\/]|$))/u
const WIN_DEVICE_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|:|$)/iu
const MINIFIED_RE = /\.min\.[^/\\]+$/iu
const MAX_REGEX_LINE_CHARS = 4_096

function hasUnsafeRegexComplexity(pattern: string): boolean {
  const stack: boolean[] = []
  let inCharClass = false
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]
    if (ch === '\\') { i += 2; continue }
    if (inCharClass) {
      if (ch === ']') inCharClass = false
      i += 1
      continue
    }
    if (ch === '[') { inCharClass = true; i += 1; continue }
    if (ch === '(') { stack.push(false); i += 1; continue }
    if (ch === ')') {
      const groupRisky = stack.pop() ?? false
      const next = pattern[i + 1]
      const hasOuterQuant = next === '+' || next === '*' || next === '{'
      if (groupRisky && hasOuterQuant) return true
      if (stack.length > 0 && (groupRisky || hasOuterQuant)) stack[stack.length - 1] = true
      i += 1
      continue
    }
    if ((ch === '+' || ch === '*' || ch === '{' || ch === '|') && stack.length > 0) {
      stack[stack.length - 1] = true
    }
    i += 1
  }
  return false
}

const TS_TOP_RE = new RegExp(
  '^(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?'
  + '(function\\*?\\s+[A-Za-z_$][\\w$]*\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)'
  + '|class\\s+[A-Za-z_$][\\w$]*|interface\\s+[A-Za-z_$][\\w$]*'
  + '|type\\s+[A-Za-z_$][\\w$]*\\s*(?:<[^>]*>)?\\s*=|(?:const\\s+)?enum\\s+[A-Za-z_$][\\w$]*)',
  'u',
)
const TS_ARROW_RE = new RegExp(
  '^(?:export\\s+)?(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)(?:\\s*:[^=]+)?\\s*=\\s*'
  + '(?:async\\s*)?(?:<[^>]*>\\s*)?(?:\\([^)]*\\)(?:\\s*:\\s*[^=]+)?|[A-Za-z_$][\\w$]*)\\s*=>',
  'u',
)
const TS_METHOD_RE = new RegExp(
  '^\\s*(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\\s+)*'
  + '([A-Za-z_$#][\\w$]*)\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)',
  'u',
)
const JAVA_TYPE_RE = new RegExp(
  '^\\s*(?:(?:public|protected|private|abstract|final|static|sealed|non-sealed)\\s+)*'
  + '(?:class|interface|enum|record|@interface)\\s+[A-Za-z_]\\w*',
  'u',
)
const JAVA_METHOD_RE = new RegExp(
  '^\\s*(?:(?:public|protected|private|static|final|abstract|synchronized|native|default)\\s+)+'
  + '(?:<[^>]+>\\s+)?[A-Za-z_][\\w<>,[\\].? ]*\\s+([A-Za-z_]\\w*)\\s*\\([^)]*\\)',
  'u',
)

/** Canonical output payload returned by the 3 read-only harness batch tools. */
export interface HarnessBatchToolOutput {
  readonly ok: true
  readonly total: number
  readonly succeeded: number
  readonly failed: number
  readonly truncated: boolean
  readonly output: string
}

interface BatchItemResult { readonly ok: boolean; readonly block: string }
interface WorkingDirectoryPort { ensure(agent: Agent, signal?: AbortSignal): Promise<string> }

const BATCH_OUTPUT_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' as const, required: true as const },
    total: { type: 'integer' as const, required: true as const },
    succeeded: { type: 'integer' as const, required: true as const },
    failed: { type: 'integer' as const, required: true as const },
    truncated: { type: 'boolean' as const, required: true as const },
    output: { type: 'string' as const, required: true as const },
  },
}

const clampInt = (v: number | undefined, def: number, min: number, max: number): number => (
  v === undefined || !Number.isFinite(v) ? def : Math.max(min, Math.min(max, Math.trunc(v)))
)
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const normCase = (p: string): string => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p))
const isBinaryBuffer = (b: Buffer): boolean => b.subarray(0, Math.min(b.length, BINARY_PROBE_BYTES)).includes(0)

function isPathInsideRoot(rootReal: string, candReal: string): boolean {
  const r = normCase(rootReal)
  const c = normCase(candReal)
  return c === r || c.startsWith(r.endsWith(sep) ? r : `${r}${sep}`)
}

function toPosixRel(rootReal: string, targetReal: string): string {
  if (normCase(targetReal) === normCase(rootReal)) return '.'
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`
  return (targetReal.length >= prefix.length ? targetReal.slice(prefix.length) : targetReal).split(sep).join('/')
}

const isBatchEnabledPreset = (preset: string | undefined): boolean =>
  preset === 'chat' || preset === 'super-agent' || preset === 'study-scaffold' || preset === 'study-socratic'

/**
 * Determine whether an Agent should receive the read-only harness batch tools.
 * Mounted on `chat`, `super-agent`, `study-scaffold`, and `study-socratic` root Agents AND their
 * subagents (including inherited preset), while staying isolated from `standard` and `minimal` presets.
 * @param agent - Candidate Agent instance to evaluate.
 * @param agents - Optional live agent registry used to walk parent sessions when a subagent omits `agentPreset`.
 * @returns `true` when the agent should mount the read-only batch exploration tools.
 */
export function isHarnessBatchEligibleAgent(agent: Agent, agents?: Pick<AgentRegistry, 'get'>): boolean {
  const { agentPreset, origin, parentSession } = agent.session.header
  if (isBatchEnabledPreset(agentPreset)) return true
  if (agentPreset !== undefined || origin !== 'subagent' || agents === undefined) return false

  let cur = parentSession
  const visited = new Set<string>([String(agent.session.id)])
  for (let depth = 0; depth < 8 && cur !== undefined; depth += 1) {
    const key = String(cur)
    if (visited.has(key)) break
    visited.add(key)
    const parent = agents.get(cur)
    if (parent === undefined) break
    const p = parent.session.header.agentPreset
    if (isBatchEnabledPreset(p)) return true
    if (p !== undefined) return false
    cur = parent.session.header.parentSession
  }
  return false
}

/** Block `.env`, `.env.*` (except `.env.example`), `*.pem`, `*.key`, `id_rsa*`, and `credentials.json`. */
export function isSecretFilePath(filePath: string): boolean {
  for (const seg of filePath.split(/[\\/]+/u)) {
    if (seg.length === 0) continue
    const lower = seg.toLowerCase()
    if (lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example')) return true
    if (lower.endsWith('.pem') || lower.endsWith('.key') || lower.startsWith('id_rsa') || lower === 'credentials.json') return true
  }
  return false
}

/** Reject NUL bytes, Windows NT device prefixes, reserved DOS device names, and NTFS ADS streams. */
export function validateSafeRawPath(rawPath: string): void {
  if (rawPath.trim().length === 0) throw new Error('path must not be empty')
  if (rawPath.includes('\0')) throw new Error('path contains NUL byte')
  if (WIN_NT_PREFIX_RE.test(rawPath)) throw new Error(`blocked Windows NT device prefix: ${rawPath}`)
  const segments = rawPath.split(/[\\/]+/u)
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    if (seg === undefined || seg.length === 0) continue
    if (WIN_DEVICE_RE.test(seg.replace(/[. ]+$/u, ''))) throw new Error(`blocked Windows reserved device name: ${seg}`)
    if (process.platform === 'win32' && seg.includes(':') && !(i === 0 && /^[A-Za-z]:$/u.test(seg))) {
      throw new Error(`blocked Windows NTFS stream path: ${seg}`)
    }
  }
}

function peekWorkingDirectory(ctx: object): WorkingDirectoryPort | undefined {
  if (!('get' in ctx) || typeof ctx.get !== 'function') return undefined
  const svc: unknown = (ctx.get as (name: string) => unknown)('workingDirectory')
  if (typeof svc !== 'object' || svc === null) return undefined
  return typeof Reflect.get(svc, 'ensure') === 'function' ? svc as WorkingDirectoryPort : undefined
}

async function resolveWorkspaceRoot(scope: Context, agent: Agent, exec: ToolRunContext, signal: AbortSignal): Promise<string> {
  const active = exec.agent ?? agent
  const wd = peekWorkingDirectory(scope) ?? peekWorkingDirectory(active.ctx)
  let rawRoot: string
  if (wd !== undefined) rawRoot = await wd.ensure(active, signal)
  else if (typeof active.session.header.cwd === 'string' && active.session.header.cwd.length > 0) rawRoot = active.session.header.cwd
  else rawRoot = process.cwd()
  return await realpath(rawRoot)
}

async function resolveContainedTarget(rootReal: string, rawPath: string, allowDir = false) {
  validateSafeRawPath(rawPath)
  if (isSecretFilePath(rawPath)) throw new Error(`blocked secret file: ${rawPath}`)
  const candidate = resolve(rootReal, rawPath)
  if (!isPathInsideRoot(rootReal, candidate)) throw new Error(`path escapes workspace root: ${rawPath}`)
  const real = await realpath(candidate)
  if (!isPathInsideRoot(rootReal, real)) throw new Error(`symlink target escapes workspace root: ${rawPath}`)
  if (isSecretFilePath(real)) throw new Error(`blocked secret file target: ${rawPath}`)
  const info = await stat(real)
  if (info.isDirectory()) {
    if (!allowDir) throw new Error(`target is a directory, not a file: ${rawPath}`)
    return { realPath: real, displayPath: toPosixRel(rootReal, real), isDirectory: true, size: 0 }
  }
  if (!info.isFile()) throw new Error(`target is not a regular file: ${rawPath}`)
  return { realPath: real, displayPath: toPosixRel(rootReal, real), isDirectory: false, size: info.size }
}

function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

function sliceUtf16Prefix(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text
  const boundary = text.charCodeAt(maxUnits - 1)
  const end = boundary >= 0xd800 && boundary <= 0xdbff ? maxUnits - 1 : maxUnits
  return text.slice(0, end)
}

async function readContainedUtf8File(rootReal: string, rawPath: string, maxFileBytes: number) {
  const resolved = await resolveContainedTarget(rootReal, rawPath)
  if (resolved.size > maxFileBytes) throw new Error(`file exceeds ${String(maxFileBytes)} byte limit`)
  const buf = await readFile(resolved.realPath)
  if (isBinaryBuffer(buf)) throw new Error('binary file detected (NUL byte in first 4 KiB)')
  const text = buf.toString('utf8')
  return { ...resolved, text, lines: splitLines(text) }
}

function shouldSkipSearchFile(name: string): boolean {
  const lower = name.toLowerCase()
  return SKIP_LOCKS.has(lower) || MINIFIED_RE.test(lower) || lower.endsWith('.map') || isSecretFilePath(name)
}

function compileGlobSeg(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length;) {
    const ch = raw.charAt(i)
    if (ch === '*' && raw.charAt(i + 1) === '*') {
      const hasSlash = raw.charAt(i + 2) === '/'
      out += hasSlash ? '(?:.*/)?' : '.*'
      i += hasSlash ? 3 : 2
    } else if (ch === '*') { out += '[^/]*'; i += 1 }
    else if (ch === '?') { out += '[^/]'; i += 1 }
    else { out += /[.+^$()|[\]\\]/u.test(ch) ? `\\${ch}` : ch; i += 1 }
  }
  return out
}

function compileGlob(pattern: string, caseSensitive: boolean): { readonly regex: RegExp; readonly matchBase: boolean } {
  const norm = pattern.replace(/\\/gu, '/').replace(/^\.\//u, '')
  if (norm.length === 0 || norm.length > SEARCH_LIMITS.maxPatLen) {
    throw new Error(`glob pattern length must be 1..${String(SEARCH_LIMITS.maxPatLen)}`)
  }
  let body = ''
  for (let i = 0; i < norm.length;) {
    if (norm.charAt(i) === '{') {
      const close = norm.indexOf('}', i + 1)
      if (close > i + 1 && !norm.slice(i + 1, close).includes('{')) {
        body += `(?:${norm.slice(i + 1, close).split(',').slice(0, 16).map(compileGlobSeg).join('|')})`
        i = close + 1
        continue
      }
    }
    const next = norm.indexOf('{', i)
    const chunk = next === -1 ? norm.slice(i) : (next === i ? '{' : norm.slice(i, next))
    body += chunk === '{' ? '\\{' : compileGlobSeg(chunk)
    i += chunk.length
  }
  return { regex: new RegExp(`^${body}$`, caseSensitive ? 'u' : 'iu'), matchBase: !norm.includes('/') }
}

function compileMatcher(kind: 'text' | 'regex' | 'glob', pattern: string, caseSensitive: boolean) {
  if (pattern.length === 0) throw new Error('pattern must not be empty')
  if (pattern.length > SEARCH_LIMITS.maxPatLen) throw new Error(`pattern exceeds ${String(SEARCH_LIMITS.maxPatLen)} characters`)
  if (kind === 'glob') return { glob: compileGlob(pattern, caseSensitive) }
  if (kind === 'text') {
    const needle = caseSensitive ? pattern : pattern.toLowerCase()
    return { matchLine: (line: string) => (caseSensitive ? line.includes(needle) : line.toLowerCase().includes(needle)) }
  }
  if (hasUnsafeRegexComplexity(pattern)) throw new Error('regex rejected due to nested quantifier or alternation complexity')
  try {
    const regex = new RegExp(pattern, caseSensitive ? 'u' : 'iu')
    return { matchLine: (line: string) => regex.test(sliceUtf16Prefix(line, MAX_REGEX_LINE_CHARS)) }
  } catch (error: unknown) {
    throw new Error(`invalid regex: ${errorMessage(error)}`)
  }
}

interface SearchQueryInput {
  readonly kind: 'text' | 'regex' | 'glob'
  readonly pattern: string
  readonly path?: string
  readonly case_sensitive?: boolean
  readonly max_matches?: number
}

async function runSingleSearchQuery(
  index: number, rootReal: string, query: SearchQueryInput, signal: AbortSignal,
): Promise<BatchItemResult> {
  const prefix = `## Query ${String(index + 1)} [${query.kind}] ${JSON.stringify(query.pattern)}`
  try {
    signal.throwIfAborted()
    const caseSensitive = query.case_sensitive ?? (query.kind === 'glob' ? process.platform !== 'win32' : true)
    const maxHits = clampInt(query.max_matches, SEARCH_LIMITS.defHits, 1, SEARCH_LIMITS.maxHits)
    const matcher = compileMatcher(query.kind, query.pattern, caseSensitive)
    const start = query.path !== undefined && query.path.trim().length > 0
      ? await resolveContainedTarget(rootReal, query.path, true)
      : { realPath: rootReal, displayPath: '.', isDirectory: true, size: 0 }

    const hits: string[] = []
    const walkState = { scanned: 0, capped: false }
    const visitedDirs = new Set<string>()
    const shouldStop = (): boolean => hits.length >= maxHits || walkState.capped || signal.aborted

    const inspectFile = async (fileReal: string, fileSize: number): Promise<void> => {
      if (shouldStop()) return
      if (walkState.scanned >= SEARCH_LIMITS.maxFiles) { walkState.capped = true; return }
      walkState.scanned += 1
      const rel = toPosixRel(rootReal, fileReal)
      if (matcher.glob !== undefined) {
        if (matcher.glob.regex.test(rel) || (matcher.glob.matchBase && matcher.glob.regex.test(basename(rel)))) hits.push(rel)
        return
      }
      if (fileSize > SEARCH_LIMITS.maxFileBytes) return
      let buf: Buffer
      try { buf = await readFile(fileReal) } catch { return }
      if (isBinaryBuffer(buf)) return
      const lines = splitLines(buf.toString('utf8'))
      for (let i = 0; i < lines.length && hits.length < maxHits; i += 1) {
        const line = lines[i]
        if (line !== undefined && matcher.matchLine(line)) {
          const shown = line.length > SEARCH_LIMITS.maxLineChars ? `${sliceUtf16Prefix(line, SEARCH_LIMITS.maxLineChars)}...` : line
          hits.push(`${rel}:${String(i + 1)}: ${shown}`)
        }
      }
    }

    const walkDir = async (dirReal: string): Promise<void> => {
      if (shouldStop()) return
      const key = normCase(dirReal)
      if (visitedDirs.has(key)) return
      visitedDirs.add(key)

      let entries: Dirent[]
      try { entries = await readdir(dirReal, { withFileTypes: true }) } catch { return }
      entries.sort((a, b) => a.name.localeCompare(b.name))

      for (const entry of entries) {
        if (shouldStop()) break
        const name = entry.name
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(name.toLowerCase()) && !isSecretFilePath(name)) await walkDir(join(dirReal, name))
        } else if (entry.isFile()) {
          if (shouldSkipSearchFile(name)) continue
          const full = join(dirReal, name)
          if (matcher.glob !== undefined) {
            await inspectFile(full, 0)
          } else {
            let st: Stats
            try { st = await stat(full) } catch { continue }
            if (st.isFile()) await inspectFile(full, st.size)
          }
        } else if (entry.isSymbolicLink() && !shouldSkipSearchFile(name)) {
          let targetReal: string
          let st: Stats
          try {
            targetReal = await realpath(join(dirReal, name))
            if (!isPathInsideRoot(rootReal, targetReal) || isSecretFilePath(targetReal)) continue
            st = await stat(targetReal)
          } catch { continue }
          if (st.isDirectory() && !SKIP_DIRS.has(basename(targetReal).toLowerCase())) await walkDir(targetReal)
          else if (st.isFile()) await inspectFile(targetReal, st.size)
        }
      }
    }

    if (start.isDirectory) await walkDir(start.realPath)
    else await inspectFile(start.realPath, start.size)

    const capNote = walkState.capped ? `, scan capped at ${String(SEARCH_LIMITS.maxFiles)} files` : ''
    const unit = query.kind === 'glob' ? 'files' : 'hits'
    return { ok: true, block: `${prefix} (${String(hits.length)} ${unit}${capNote})\n${hits.length > 0 ? hits.join('\n') : '(no matches)'}` }
  } catch (error: unknown) {
    return { ok: false, block: `${prefix} (ERROR)\nError: ${errorMessage(error)}` }
  }
}

function scanBraces(line: string, inBlockComment: boolean): { readonly delta: number; readonly inBlock: boolean } {
  let inBlock = inBlockComment
  let quote: string | undefined
  let escaped = false
  let delta = 0
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i)
    const next = line.charAt(i + 1)
    if (inBlock) { if (ch === '*' && next === '/') { inBlock = false; i += 1 } continue }
    if (quote !== undefined) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = undefined
      continue
    }
    if (ch === '/' && next === '/') break
    if (ch === '/' && next === '*') { inBlock = true; i += 1; continue }
    if (ch === '"' || ch === '\'' || ch === '`') { quote = ch; continue }
    if (ch === '{') delta += 1
    else if (ch === '}') delta -= 1
  }
  return { delta, inBlock }
}

function outlineTsJs(lines: readonly string[]): string[] {
  const out: string[] = []
  let depth = 0
  let inBlock = false
  const classDepths: number[] = []
  let pendingClass = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const trimmed = line.trim()
    const lineNo = String(i + 1)
    const info = scanBraces(line, inBlock)

    if (!inBlock && trimmed.length > 0 && !trimmed.startsWith('//') && !trimmed.startsWith('*')) {
      if (depth === 0) {
        const top = TS_TOP_RE.exec(trimmed)
        if (top !== null) {
          out.push(`L${lineNo}: ${top[0]}`)
          if (/\bclass\s+[A-Za-z_$]/u.test(top[0])) pendingClass = true
        } else if (TS_ARROW_RE.test(trimmed)) {
          out.push(`L${lineNo}: ${trimmed.split('=>')[0]?.trim() ?? trimmed} =>`)
        }
      } else if (depth === classDepths[classDepths.length - 1]) {
        const m = TS_METHOD_RE.exec(line)
        if (m?.[1] !== undefined && !JS_CTRL.has(m[1])) out.push(`  L${lineNo}: ${m[0].trim()}`)
      }
    }

    const nextDepth = Math.max(0, depth + info.delta)
    if (pendingClass && nextDepth > depth) { classDepths.push(nextDepth); pendingClass = false }
    while (classDepths.length > 0) {
      const topDepth = classDepths[classDepths.length - 1]
      if (topDepth === undefined || nextDepth >= topDepth) break
      classDepths.pop()
    }
    depth = nextDepth
    inBlock = info.inBlock
  }
  return out
}

function outlineJson(text: string, lines: readonly string[]): string[] {
  const out: string[] = []
  let depth = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (depth === 1) {
      const m = /^\s*"([^"]+)"\s*:/u.exec(line)
      if (m?.[1] !== undefined) out.push(`L${String(i + 1)}: "${m[1]}"`)
    }
    depth = Math.max(0, depth + scanBraces(line, false).delta)
  }
  if (out.length === 0 && lines.length <= 2) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        for (const key of Object.keys(parsed)) out.push(`L1: "${key}"`)
      }
    } catch { return [] }
  }
  return out
}

function extractOutline(ext: string, text: string, lines: readonly string[]): string[] | undefined {
  if (TS_EXTS.has(ext)) return outlineTsJs(lines)
  if (ext === '.json') return outlineJson(text, lines)

  const out: string[] = []
  if (ext === '.py' || ext === '.pyi') {
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^(\s*)(async\s+def|def|class)\s+([A-Za-z_]\w*(?:\s*\([^)]*\))?)/u.exec(lines[i] ?? '')
      if (m?.[2] !== undefined && m[3] !== undefined) out.push(`${(m[1]?.length ?? 0) > 0 ? '  ' : ''}L${String(i + 1)}: ${m[2]} ${m[3]}`)
    }
    return out
  }
  if (ext === '.go' || ext === '.rs') {
    const re = ext === '.go'
      ? /^()(?:func\s+(?:\([^)]+\)\s+)?[A-Za-z_]\w*\s*\([^)]*\)|type\s+[A-Za-z_]\w*\s+(?:struct|interface)\b)/u
      : /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:fn|struct|enum|trait|impl|mod|type)\s+[^{;]+/u
    for (let i = 0; i < lines.length; i += 1) {
      const m = re.exec(lines[i] ?? '')
      if (m !== null) out.push(`${(m[1]?.length ?? 0) > 0 ? '  ' : ''}L${String(i + 1)}: ${m[0].trim()}`)
    }
    return out
  }
  if (ext === '.java') {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      const t = JAVA_TYPE_RE.exec(line)
      if (t !== null) { out.push(`L${String(i + 1)}: ${t[0].trim()}`); continue }
      const m = JAVA_METHOD_RE.exec(line)
      if (m?.[1] !== undefined && !JS_CTRL.has(m[1])) out.push(`  L${String(i + 1)}: ${m[0].trim()}`)
    }
    return out
  }
  if (ext === '.md' || ext === '.mdx') {
    let inFence = false
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (/^\s*(?:`{3,}|~{3,})/u.test(line)) { inFence = !inFence; continue }
      if (inFence) continue
      const m = /^(#{1,4})\s+(.+?)\s*$/u.exec(line)
      if (m?.[1] !== undefined && m[2] !== undefined) out.push(`L${String(i + 1)}: ${m[1]} ${m[2]}`)
    }
    return out
  }
  if (ext === '.yaml' || ext === '.yml') {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (line.startsWith('#') || line.startsWith('---') || line.startsWith('...')) continue
      const m = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:/u.exec(line)
      if (m?.[1] !== undefined) out.push(`L${String(i + 1)}: ${m[1]}`)
    }
    return out
  }
  return undefined
}

async function runBatchExecution<T>(
  toolName: string,
  agent: Agent,
  scope: Context,
  lifetime: AbortSignal,
  exec: ToolRunContext,
  items: readonly T[],
  limits: { readonly maxItems: number; readonly defBytes: number; readonly maxBytes: number },
  maxBytesArg: number | undefined,
  fieldName: string,
  runner: (item: T, index: number, rootReal: string, signal: AbortSignal) => Promise<BatchItemResult>,
): Promise<HarnessBatchToolOutput> {
  const agents = agent.ctx.get('agents')
  if (agents === undefined || exec.agent !== agent || agents.get(agent.id) !== agent) {
    throw new Error(`${toolName}: caller is not the live registered owner Agent.`)
  }
  const signal = AbortSignal.any([lifetime, exec.signal])
  signal.throwIfAborted()
  if (items.length < 1 || items.length > limits.maxItems) {
    throw new ToolArgsError([`${toolName}: ${fieldName} must contain 1..${String(limits.maxItems)} items.`])
  }
  const budget = clampInt(maxBytesArg, limits.defBytes, MIN_OUT_BYTES, limits.maxBytes)
  const rootReal = await resolveWorkspaceRoot(scope, agent, exec, signal)
  const results = await Promise.all(items.map((item, idx) => runner(item, idx, rootReal, signal)))
  const succeeded = results.filter(r => r.ok).length
  const { truncated, text } = truncateUtf8Bytes(results.map(r => r.block).join('\n\n'), budget)
  return { ok: true, total: results.length, succeeded, failed: results.length - succeeded, truncated, output: text }
}

const markReadonly = (def: ToolDefinition): ToolDefinition => Object.assign(def, { readOnly: true as const, planAccess: 'read' as const })

function buildBatchReadTool(agent: Agent, scope: Context, lifetime: AbortSignal): ToolDefinition {
  return markReadonly(defineTool({
    name: BATCH_READ_TOOL_NAME,
    description:
      'Read 1-12 workspace files or line slices concurrently in one call. '
      + 'Blocks secrets, binary, and out-of-workspace paths; truncates UTF-8 safely within max_bytes.',
    isConcurrencySafe: () => true,
    parameters: {
      targets: {
        type: 'array', required: true, description: '1-12 read targets ({ path, start_line?, end_line? }).',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            path: { type: 'string', required: true, description: 'Workspace file path.' },
            start_line: { type: 'integer', description: 'Optional 1-based inclusive start line.' },
            end_line: { type: 'integer', description: 'Optional 1-based inclusive end line.' },
          },
        },
      },
      max_bytes: { type: 'integer', description: 'UTF-8 byte budget (1024-49152, default 32768).' },
    },
    output: { schema: BATCH_OUTPUT_SCHEMA, render: (_a, v) => [{ type: 'text' as const, text: v.output }] },
    presentCall: args => ({ card: 'generic', title: `Batch read (${String(args.targets.length)} files)`, kind: 'read' }),
    execute: (args, exec) => runBatchExecution(
      BATCH_READ_TOOL_NAME, agent, scope, lifetime, exec, args.targets, READ_LIMITS, args.max_bytes, 'targets',
      async (target, _idx, rootReal, signal) => {
        try {
          signal.throwIfAborted()
          const file = await readContainedUtf8File(rootReal, target.path, READ_LIMITS.maxFileBytes)
          const total = file.lines.length
          const start = target.start_line !== undefined ? Math.max(1, target.start_line) : 1
          if (target.end_line !== undefined && target.end_line < start) {
            throw new Error(`invalid line range: end_line (${String(target.end_line)}) < start_line (${String(start)})`)
          }
          if (total === 0) return { ok: true, block: `=== ${file.displayPath} (empty, 0 lines) ===` }
          if (start > total) {
            return { ok: true, block: `=== ${file.displayPath} (lines ${String(start)}-${String(start)} of ${String(total)}, out of range) ===` }
          }
          const end = target.end_line !== undefined ? Math.min(total, target.end_line) : total
          const numbered = file.lines.slice(start - 1, end).map((t, i) => `${String(start + i)}: ${t}`)
          return { ok: true, block: `=== ${file.displayPath} (lines ${String(start)}-${String(end)} of ${String(total)}) ===\n${numbered.join('\n')}` }
        } catch (error: unknown) {
          return { ok: false, block: `=== ${target.path} (ERROR) ===\nError: ${errorMessage(error)}` }
        }
      },
    ),
  }))
}

function buildBatchSearchTool(agent: Agent, scope: Context, lifetime: AbortSignal): ToolDefinition {
  return markReadonly(defineTool({
    name: BATCH_SEARCH_TOOL_NAME,
    description:
      'Run 1-8 read-only workspace searches (text/regex/glob) in parallel with zero external binaries. '
      + 'Skips build/vendor/binary/secret files; caps output at max_bytes.',
    isConcurrencySafe: () => true,
    parameters: {
      queries: {
        type: 'array', required: true, description: '1-8 search queries ({ kind, pattern, path?, case_sensitive?, max_matches? }).',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, enum: ['text', 'regex', 'glob'], description: 'Search mode.' },
            pattern: { type: 'string', required: true, description: 'Text, regex (<=256 chars), or glob.' },
            path: { type: 'string', description: 'Optional sub-path within workspace.' },
            case_sensitive: { type: 'boolean', description: 'Case sensitivity toggle.' },
            max_matches: { type: 'integer', description: 'Max hits (1-200, default 30).' },
          },
        },
      },
      max_bytes: { type: 'integer', description: 'UTF-8 byte budget (1024-32768, default 24576).' },
    },
    output: { schema: BATCH_OUTPUT_SCHEMA, render: (_a, v) => [{ type: 'text' as const, text: v.output }] },
    presentCall: args => ({ card: 'generic', title: `Batch search (${String(args.queries.length)} queries)`, kind: 'search' }),
    execute: (args, exec) => runBatchExecution(
      BATCH_SEARCH_TOOL_NAME, agent, scope, lifetime, exec, args.queries, SEARCH_LIMITS, args.max_bytes, 'queries',
      (q, idx, rootReal, signal) => runSingleSearchQuery(idx, rootReal, q, signal),
    ),
  }))
}

function buildCodeOutlineTool(agent: Agent, scope: Context, lifetime: AbortSignal): ToolDefinition {
  return markReadonly(defineTool({
    name: CODE_OUTLINE_TOOL_NAME,
    description:
      'Extract fast zero-LLM structural symbol outlines with 1-based line numbers '
      + 'for 1-10 workspace files (TS/JS/Py/Go/Rust/Java/MD/JSON/YAML).',
    isConcurrencySafe: () => true,
    parameters: {
      paths: { type: 'array', required: true, description: '1-10 workspace file paths to outline.', items: { type: 'string' } },
      max_bytes: { type: 'integer', description: 'UTF-8 byte budget (1024-32768, default 20480).' },
    },
    output: { schema: BATCH_OUTPUT_SCHEMA, render: (_a, v) => [{ type: 'text' as const, text: v.output }] },
    presentCall: args => ({ card: 'generic', title: `Code outline (${String(args.paths.length)} files)`, kind: 'read' }),
    execute: (args, exec) => runBatchExecution(
      CODE_OUTLINE_TOOL_NAME, agent, scope, lifetime, exec, args.paths, OUTLINE_LIMITS, args.max_bytes, 'paths',
      async (rawPath, _idx, rootReal, signal) => {
        try {
          signal.throwIfAborted()
          const file = await readContainedUtf8File(rootReal, rawPath, OUTLINE_LIMITS.maxFileBytes)
          const ext = extname(file.realPath).toLowerCase()
          const symbols = extractOutline(ext, file.text, file.lines)
          const header = `=== ${file.displayPath} (${String(file.lines.length)} lines) ===`
          if (symbols === undefined) return { ok: true, block: `${header}\n(no outline extractor for ${ext || 'plain text'})` }
          return { ok: true, block: `${header}\n${symbols.length > 0 ? symbols.join('\n') : '(no symbols found)'}` }
        } catch (error: unknown) {
          return { ok: false, block: `=== ${rawPath} (ERROR) ===\nError: ${errorMessage(error)}` }
        }
      },
    ),
  }))
}

/**
 * Register the 3 Windows-native, strictly read-only batch exploration tools
 * (`avenlo_batch_read`, `avenlo_batch_search`, `avenlo_code_outline`) on a live Agent.
 * @param agent - Live Agent owning the registered tools.
 * @param scope - Host Cordis context providing optional working-directory resolution.
 * @param lifetime - Plugin lifetime abort signal bounding in-flight batch operations.
 * @returns Idempotent disposer that unregisters all 3 batch tools from `agent.ctx.tools`.
 */
export function registerHarnessBatchTools(agent: Agent, scope: Context, lifetime: AbortSignal): () => void {
  const disposers = [
    agent.ctx.tools.register(buildBatchReadTool(agent, scope, lifetime)),
    agent.ctx.tools.register(buildBatchSearchTool(agent, scope, lifetime)),
    agent.ctx.tools.register(buildCodeOutlineTool(agent, scope, lifetime)),
  ]
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers) dispose()
  }
}
