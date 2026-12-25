/**
 * Windows extended/NT path prefix inspection, test-suite weakening detection,
 * and strict pure test-runner command whitelisting for `@deepseek-ai/dsh-avenlo-practice`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/command-policy
 */

import { posix as posixPath } from 'node:path'
import { isPlainRecord, toPosixSlashes } from './shared.ts'
import type { PracticeBoundaryState } from './types.ts'

/** Return whether `posixValue` starts with a Windows drive-letter root (`C:/` or bare `C:`). */
export function isWindowsDrivePath(posixValue: string): boolean {
  return /^[a-zA-Z]:(?:\/|$)/u.test(posixValue)
}

/**
 * Strip Windows/NTFS trailing dots and ASCII spaces from a single path segment
 * while preserving navigation segments (`.` / `..`) and dot-only names.
 */
export function normalizeWindowsPathSegment(seg: string): string {
  if (seg === '.' || seg === '..') return seg
  const stripped = seg.replace(/[. ]+$/u, '')
  if (stripped.length > 0) return stripped
  const trimmedSpace = seg.replace(/ +$/u, '')
  return trimmedSpace === '.' || trimmedSpace === '..' ? trimmedSpace : seg
}

/** Split a POSIX-normalized path tail into segments, applying NTFS trailing dot/space stripping on Windows. */
export function splitPathSegments(posixTail: string, normalizeWin32 = process.platform === 'win32'): string[] {
  const raw = posixTail.split('/').filter(seg => seg.length > 0 && seg !== '.')
  if (!normalizeWin32) return raw
  return raw.map(normalizeWindowsPathSegment).filter(seg => seg.length > 0 && seg !== '.')
}

/** Result of normalizing Windows extended/device prefixes and detecting ADS/UNC hazards. */
export interface WindowsPathInspection {
  /** Normalized path with safe `\\?\C:\...` / `\\.\C:\...` / `\\?\UNC\...` prefixes stripped. */
  readonly normalizedPath: string
  /** True when the path uses an extended or device namespace that cannot safely map to a local drive path. */
  readonly isUnsafeDevice: boolean
  /** True when the path targets a UNC share (`\\server\share` or `\\?\UNC\...`). */
  readonly isUnc: boolean
  /** True when the path carries a colon after any Windows drive prefix (NTFS ADS such as `::$DATA`). */
  readonly hasNtfsAds: boolean
  /** True when the path uses a Windows drive-relative form (`C:src/secret.ts`) lacking a root separator. */
  readonly isDriveRelative: boolean
}

const WINDOWS_EXTENDED_OR_DEVICE_PREFIX = /^[\\/]{2}[?.](?:[\\/]|$)/u
const WINDOWS_NT_OBJECT_MANAGER_PREFIX = /^[\\/]{1,2}\?\?(?:[\\/]|$)/u
const WINDOWS_UNC_AFTER_EXTENDED = /^unc[\\/]/iu
const WINDOWS_UNC_PREFIX = /^[\\/]{2}/u
const WINDOWS_DRIVE_PREFIX = /^[a-zA-Z]:(?:[\\/]|$)/u
const WINDOWS_DRIVE_RELATIVE_PREFIX = /^[a-zA-Z]:[^\\/]/u
const WINDOWS_DRIVE_COLON = /^[a-zA-Z]:/u
const URI_SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u
const FILE_URI_PREFIX = /^file:\/\//iu
const FILE_URI_DRIVE_PATH = /^\/[a-zA-Z]:(?:[\\/]|$)/u
const FILE_URI_DRIVE_RELATIVE_PATH = /^\/[a-zA-Z]:[^\\/]/u

/**
 * Strip safe Windows extended/device prefixes (`\\?\`, `\\.\`, `\\?\UNC\`) and flag
 * NT Object Manager prefixes (`\??\`, `\\??\`), non-drive device namespaces, UNC paths,
 * Windows drive-relative paths (`C:foo`), `file://` URI device/UNC/ADS hazards, and NTFS ADS colons (`::$DATA`).
 * @param rawPath - Raw path string from a tool argument or working directory.
 * @returns Structured normalization and hazard flags for fail-closed boundary evaluation.
 */
export function inspectWindowsPathPrefix(rawPath: string): WindowsPathInspection {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) {
    return { normalizedPath: '', isUnsafeDevice: false, isUnc: false, hasNtfsAds: false, isDriveRelative: false }
  }

  let normalizedPath = trimmed
  let isUnsafeDevice = false
  let isUnc = false
  let isDriveRelative = false

  const ntMatch = WINDOWS_NT_OBJECT_MANAGER_PREFIX.exec(trimmed)
  const isWin32DevicePrefix = ntMatch === null && WINDOWS_EXTENDED_OR_DEVICE_PREFIX.test(trimmed)

  if (ntMatch !== null || isWin32DevicePrefix) {
    const prefixLen = ntMatch !== null ? ntMatch[0].length : 4
    if (ntMatch !== null || trimmed.length < 4) {
      isUnsafeDevice = true
    }
    if (trimmed.length >= prefixLen) {
      const rest = trimmed.slice(prefixLen)
      if (WINDOWS_UNC_AFTER_EXTENDED.test(rest)) {
        const uncTail = rest.slice(4)
        isUnc = true
        if (uncTail.length === 0 || (!uncTail.includes('\\') && !uncTail.includes('/'))) {
          isUnsafeDevice = true
        } else {
          normalizedPath = `\\\\${uncTail}`
        }
      } else if (WINDOWS_DRIVE_PREFIX.test(rest)) {
        normalizedPath = rest
      } else {
        isUnsafeDevice = true
      }
    }
  } else if (WINDOWS_UNC_PREFIX.test(trimmed)) {
    isUnc = true
  }

  let hasNtfsAds = false
  if (FILE_URI_PREFIX.test(normalizedPath)) {
    const withoutScheme = normalizedPath.slice('file://'.length)
    const firstSlash = withoutScheme.search(/[\\/]/u)
    const authority = firstSlash === -1 ? withoutScheme : withoutScheme.slice(0, firstSlash)
    const rawUriPath = firstSlash === -1 ? '' : withoutScheme.slice(firstSlash)
    const hasRemoteAuthority = authority.length > 0 && authority.toLowerCase() !== 'localhost'
    if (hasRemoteAuthority) {
      isUnc = true
    }
    let decodedUriPath = rawUriPath
    try {
      decodedUriPath = decodeURIComponent(rawUriPath)
    } catch {
      isUnsafeDevice = true
    }
    const decodedTail = decodedUriPath.startsWith('/') ? decodedUriPath.slice(1) : ''
    if (
      WINDOWS_NT_OBJECT_MANAGER_PREFIX.test(decodedUriPath)
      || WINDOWS_EXTENDED_OR_DEVICE_PREFIX.test(decodedUriPath)
      || (decodedTail.length > 0 && (
        WINDOWS_NT_OBJECT_MANAGER_PREFIX.test(decodedTail)
        || WINDOWS_EXTENDED_OR_DEVICE_PREFIX.test(decodedTail)
      ))
    ) {
      isUnsafeDevice = true
    } else if (
      WINDOWS_UNC_PREFIX.test(decodedUriPath)
      || (decodedTail.length > 0 && WINDOWS_UNC_PREFIX.test(decodedTail))
    ) {
      isUnc = true
    }
    const candidatePath = FILE_URI_DRIVE_PATH.test(decodedUriPath) || FILE_URI_DRIVE_RELATIVE_PATH.test(decodedUriPath)
      ? decodedUriPath.slice(1)
      : decodedUriPath
    if (WINDOWS_DRIVE_RELATIVE_PREFIX.test(candidatePath)) {
      isDriveRelative = true
    }
    const colonSearchRegion = WINDOWS_DRIVE_COLON.test(candidatePath)
      ? candidatePath.slice(2)
      : candidatePath
    hasNtfsAds = colonSearchRegion.includes(':') || /%3a/iu.test(rawUriPath)
    if (hasRemoteAuthority) {
      normalizedPath = `//${authority}${decodedUriPath}`
    } else if (candidatePath.length > 0) {
      normalizedPath = candidatePath
    }
  } else if (!URI_SCHEME_PREFIX.test(normalizedPath)) {
    if (WINDOWS_DRIVE_RELATIVE_PREFIX.test(normalizedPath)) {
      isDriveRelative = true
    }
    const colonSearchRegion = WINDOWS_DRIVE_COLON.test(normalizedPath)
      ? normalizedPath.slice(2)
      : normalizedPath
    hasNtfsAds = colonSearchRegion.includes(':')
  }

  return { normalizedPath, isUnsafeDevice, isUnc, hasNtfsAds, isDriveRelative }
}

/** Tokenize a single shell command segment while respecting single/double/backtick quotes. */
export function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '\'' | '"' | '`' | undefined

  const flush = (): void => {
    const trimmed = current.trim()
    if (trimmed.length > 0) tokens.push(trimmed)
    current = ''
  }

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (ch === undefined) break
    if (quote !== undefined) {
      if (ch === '\\' && quote !== '\'' && i + 1 < segment.length && segment[i + 1] === quote) {
        current += quote
        i += 1
        continue
      }
      if (ch === quote) {
        quote = undefined
        continue
      }
      current += ch
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (/\s|[(),<>]/u.test(ch)) {
      flush()
      continue
    }
    current += ch
  }
  flush()
  return tokens
}

/**
 * Determine whether a normalized workspace path refers to a test or spec file.
 * @param filePath - Relative workspace file path.
 * @returns True when the file is recognized as a test suite.
 */
export function isTestFilePath(filePath: string): boolean {
  const lower = toPosixSlashes(filePath.trim()).toLowerCase()
  if (/(?:^|\/)(?:__tests__|tests)\//u.test(lower)) return true
  if (/\.(?:spec|test)\.[a-z0-9]+$/u.test(lower)) return true
  if (/_test\.go$/u.test(lower)) return true
  if (/(?:^|\/)test_[^/]+\.py$/u.test(lower) || /_test\.py$/u.test(lower)) return true
  return false
}

const GLOBAL_PATTERN_CACHE = new WeakMap<readonly RegExp[], readonly RegExp[]>()

function toGlobalPatterns(patterns: readonly RegExp[]): readonly RegExp[] {
  const cached = GLOBAL_PATTERN_CACHE.get(patterns)
  if (cached !== undefined) return cached
  const compiled = patterns.map((pattern) => {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    return new RegExp(pattern.source, flags)
  })
  GLOBAL_PATTERN_CACHE.set(patterns, compiled)
  return compiled
}

function countPatternMatches(text: string, patterns: readonly RegExp[]): number {
  let total = 0
  for (const global of toGlobalPatterns(patterns)) {
    const matches = text.match(global)
    if (matches !== null) total += matches.length
  }
  return total
}

const SKIP_PATTERNS: readonly RegExp[] = [
  /\.(?:(?:skip|todo|only)(?:\.each)?|skipIf|todoIf)\s*\(/u,
  /\[\s*['"`](?:skip|only|todo|skipIf|todoIf)['"`]\s*\]/u,
  /\b(?:xit|xdescribe|xtest)\s*\(/u,
  /\bt\.(?:Skip|SkipNow)\s*\(/u,
  /@pytest\.mark\.skip\b/u,
  /@unittest\.skip\b/u,
  /#\[ignore(?:\s*\(|\])/u,
]

const ASSERTION_PATTERNS: readonly RegExp[] = [
  /\bexpect\s*\(/u,
  /\bassert\.(?:[A-Za-z_])/u,
  /\bassert\s+(?!True\b)/u,
  /\bassert(?:Equal|StrictEqual|DeepStrictEqual|Throws|Rejects|Match)\b/u,
  /\bt\.(?:Error|Errorf|Fatal|Fatalf)\s*\(/u,
  /\brequire\.(?:[A-Za-z_])/u,
  /\bassert_(?:eq|ne)!\s*\(/u,
  /\bassert!\s*\(/u,
]

const SIMPLE_LITERAL = "(?:-?\\d+(?:\\.\\d+)?|true|false|null|undefined|'[^']*?'|\"[^\"]*?\")"
const ASSERT_LITERAL_TAUTOLOGY = new RegExp(
  `\\bassert\\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\\(\\s*${SIMPLE_LITERAL}\\s*,\\s*${SIMPLE_LITERAL}\\s*\\)`,
  'u',
)

const TAUTOLOGY_PATTERNS: readonly RegExp[] = [
  /\bexpect\(\s*-?\d+(?:\.\d+)?\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*-?\d+(?:\.\d+)?\s*\)/u,
  /\bexpect\(\s*(?:'[^']*?'|"[^"]*?"|`[^`$]*?`)\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*(?:'[^']*?'|"[^"]*?"|`[^`$]*?`)\s*\)/u,
  /\bexpect\(\s*(?:true|false|null|undefined)\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*(?:true|false|null|undefined)\s*\)/u,
  /\bexpect\(\s*(?:\[\s*\]|\{\s*\})\s*\)\s*\.(?:toEqual|toStrictEqual)\(\s*(?:\[\s*\]|\{\s*\})\s*\)/u,
  /\bexpect\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*\1\s*\)/u,
  /\bexpect\s*\([^)]*\)\s*\.toBeDefined\s*\(\s*\)/u,
  /\bexpect\(\s*(?:true|-?[1-9]\d*(?:\.\d+)?|'[^']+'|"[^"]+"|`[^`$]+`|\[\s*\]|\{\s*\})\s*\)\s*\.toBeTruthy\(\s*\)/u,
  /\bexpect\(\s*(?:false|0|''|""|``|null|undefined|NaN)\s*\)\s*\.toBeFalsy\(\s*\)/u,
  /\bexpect\(\s*null\s*\)\s*\.toBeNull\(\s*\)/u,
  /\bexpect\(\s*undefined\s*\)\s*\.toBeUndefined\(\s*\)/u,
  /\bexpect\s*\([^)]*\)\s*\.toEqual\(\s*expect\.anything\(\s*\)\s*\)/u,
  ASSERT_LITERAL_TAUTOLOGY,
  /^\s*assert\s+(?:True\b|(-?\d+(?:\.\d+)?|'[^']*?'|"[^"]*?")\s*==\s*\1\b)/mu,
  /\bassert_eq!\(\s*(?:-?\d+(?:\.\d+)?|true|false|'[^']*?'|"[^"]*?")\s*,\s*(?:-?\d+(?:\.\d+)?|true|false|'[^']*?'|"[^"]*?")\s*\)/u,
  /\bassert!\(\s*true\s*\)/u,
]

/** Result of comparing test file contents before and after an AI edit to catch weakened suites. */
export interface TestWeakeningVerdict {
  readonly weakened: boolean
  readonly reason?: 'added-test-skip' | 'removed-assertions' | 'trivial-tautology-assertion'
  readonly detail?: string
}

const TEST_REGEX_PRECEDING_KEYWORDS = /(?:^|[^A-Za-z0-9_$])(?:return|throw|case|typeof|void|delete|in|of|expect|assert)$/u
const TEST_REGEX_PRECEDING_CHARS = new Set([
  '=', '(', '[', '{', ',', ':', ';', '!', '&', '|', '?', '+', '-', '~', '^', '%', '<', '>',
])

function canStartTestRegexLiteral(linePrefix: string, atFirstNonWs: boolean): boolean {
  if (atFirstNonWs) return true
  const trimmed = linePrefix.trimEnd()
  if (trimmed.length === 0) return true
  const lastChar = trimmed[trimmed.length - 1]
  if (lastChar !== undefined && TEST_REGEX_PRECEDING_CHARS.has(lastChar)) return true
  return TEST_REGEX_PRECEDING_KEYWORDS.test(trimmed)
}

function tryScanTestRegexEnd(source: string, slashIdx: number): number | undefined {
  let inCharClass = false
  for (let k = slashIdx + 1; k < source.length; k += 1) {
    const ch = source[k]
    if (ch === '\n' || ch === '\r') return undefined
    if (ch === '\\') {
      if (k + 1 >= source.length || source[k + 1] === '\n' || source[k + 1] === '\r') return undefined
      k += 1
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (ch === ']') {
      inCharClass = false
      continue
    }
    if (ch === '/' && !inCharClass) {
      if (k === slashIdx + 1) return undefined
      let end = k
      while (end + 1 < source.length && /[dgimsuvy]/u.test(source[end + 1] ?? '')) {
        end += 1
      }
      return end
    }
  }
  return undefined
}

function stripCommentsForTestWeakening(source: string): string {
  let out = ''
  let i = 0
  let lineStart = 0
  let lineFirstNonWs = true
  while (i < source.length) {
    const ch = source[i] ?? ''
    if (ch === '\n' || ch === '\r') {
      out += ch
      lineFirstNonWs = true
      i += 1
      lineStart = out.length
      continue
    }
    if (source.startsWith('"""', i) || source.startsWith("'''", i)) {
      const delim = source.slice(i, i + 3)
      out += delim
      i += 3
      lineFirstNonWs = false
      while (i < source.length) {
        if (source[i] === '\\' && i + 1 < source.length) {
          out += source.slice(i, i + 2)
          i += 2
          continue
        }
        if (source.startsWith(delim, i)) {
          out += delim
          i += 3
          break
        }
        const c = source[i] ?? ''
        out += c
        if (c === '\n' || c === '\r') {
          lineFirstNonWs = true
          lineStart = out.length
        }
        i += 1
      }
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      out += quote
      i += 1
      lineFirstNonWs = false
      while (i < source.length) {
        const c = source[i] ?? ''
        if (c === '\\' && i + 1 < source.length) {
          out += source.slice(i, i + 2)
          i += 2
          continue
        }
        out += c
        i += 1
        if (c === quote || (quote !== '`' && (c === '\n' || c === '\r'))) {
          if (c === '\n' || c === '\r') {
            lineFirstNonWs = true
            lineStart = out.length
          }
          break
        }
      }
      continue
    }
    if (ch === '/' && source[i + 1] !== '/' && source[i + 1] !== '*') {
      if (canStartTestRegexLiteral(out.slice(lineStart), lineFirstNonWs)) {
        const regexEnd = tryScanTestRegexEnd(source, i)
        if (regexEnd !== undefined) {
          out += source.slice(i, regexEnd + 1)
          i = regexEnd + 1
          lineFirstNonWs = false
          continue
        }
      }
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') {
        out += ' '
        i += 1
      }
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      out += '  '
      i += 2
      while (i < source.length) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out += '  '
          i += 2
          break
        }
        const c = source[i] ?? ''
        out += (c === '\n' || c === '\r') ? c : ' '
        if (c === '\n' || c === '\r') {
          lineFirstNonWs = true
          lineStart = out.length
        }
        i += 1
      }
      continue
    }
    if (ch === '#') {
      const next = source[i + 1] ?? ''
      const prev = i > 0 ? (source[i - 1] ?? '') : ' '
      const isRustAttr = next === '[' || (next === '!' && source[i + 2] === '[')
      const isJsPrivate = lineFirstNonWs && /^#[A-Za-z_$][A-Za-z0-9_$]*\s*[=(]/u.test(source.slice(i))
      const atCommentStart = !isRustAttr && !isJsPrivate && (lineFirstNonWs || /\s/u.test(prev))
      if (atCommentStart) {
        while (i < source.length && source[i] !== '\n' && source[i] !== '\r') {
          out += ' '
          i += 1
        }
        continue
      }
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\f' && ch !== '\v') {
      lineFirstNonWs = false
    }
    out += ch
    i += 1
  }
  return out
}

/**
 * Inspect an edit to a test file and reject skips, deleted assertions, or tautological assertions.
 * @param oldContent - Existing test file contents (empty string when creating a new test file).
 * @param newContent - Proposed candidate test file contents.
 * @returns Verdict indicating whether the edit weakens verification coverage.
 */
export function detectTestWeakening(oldContent: string, newContent: string): TestWeakeningVerdict {
  const cleanOld = stripCommentsForTestWeakening(oldContent)
  const cleanNew = stripCommentsForTestWeakening(newContent)
  const prevSkips = countPatternMatches(cleanOld, SKIP_PATTERNS)
  const nextSkips = countPatternMatches(cleanNew, SKIP_PATTERNS)
  if (nextSkips > prevSkips) {
    return {
      weakened: true,
      reason: 'added-test-skip',
      detail: 'Test file edits cannot add .skip / .only / .todo / .skipIf / .todoIf / xit / @pytest.mark.skip / #[ignore] markers.',
    }
  }

  const prevTautologies = countPatternMatches(cleanOld, TAUTOLOGY_PATTERNS)
  const nextTautologies = countPatternMatches(cleanNew, TAUTOLOGY_PATTERNS)
  if (nextTautologies > prevTautologies) {
    return {
      weakened: true,
      reason: 'trivial-tautology-assertion',
      detail: 'Test file edits cannot introduce trivial tautology assertions (e.g. expect(true).toBe(true)).',
    }
  }

  const prevAssertions = countPatternMatches(cleanOld, ASSERTION_PATTERNS)
  const nextAssertions = countPatternMatches(cleanNew, ASSERTION_PATTERNS)
  if (prevAssertions > 0 && nextAssertions < prevAssertions) {
    return {
      weakened: true,
      reason: 'removed-assertions',
      detail: `Test edit reduced assertion count from ${String(prevAssertions)} to ${String(nextAssertions)}.`,
    }
  }

  return { weakened: false }
}

const DISALLOWED_COMMAND_CHARS = new Set([
  ';', '&', '|', '>', '<', '`',
  '$', '%',
  '(', ')', '@', '{', '}',
  '\u201c', '\u201d', '\u2018', '\u2019',
  '\u2011', '\u2012', '\u2013', '\u2014', '\u2015', '\u2212', '\uff0d',
])
const CODE_EVAL_FLAGS = new Set([
  '-e', '--eval', '-c', '--exec', '-exec', '--inspect', '--inspect-brk', '--inspect-wait',
  '--execargv', '--exec-argv',
  '-w', '--watch', '--watchall', '-u', '--update', '--ui', '--browser', '--browser.enabled',
  '--fix', '-o', '--override-ini', '--config', '-r', '--require', '--import', '--loader', '--experimental-loader',
  '--setupfiles', '--setupfilesafterenv', '--globalsetup', '--globalteardown',
  '--setup-files', '--setup-files-after-env', '--global-setup', '--global-teardown',
  '--preload', '--test-preload', '--conftest', '-p', '--print', '--plugin',
  '-toolexec', '--toolexec', '--init-script', '--property',
  '--reporter', '--reporters', '--test-reporter', '--test-reporter-destination', '--merge-reports',
  '--testresultsprocessor', '--test-results-processor', '--runner', '--testrunner', '--test-runner',
  '--moduleloader', '--module-loader', '--watchplugins', '--watch-plugins', '--resolver',
  '--prettierpath', '--prettier-path', '--snapshotresolver', '--snapshot-resolver',
  '--snapshotserializers', '--snapshot-serializers', '--transform', '--preset',
  '--root', '--rootdir', '--environment', '--testenvironment', '--testsequencer',
  '--dependencyextractor', '--coverage.provider', '--coverage.customprovidermodule',
  '--output-file', '--outputfile', '--workspace', '--confcutdir', '--basetemp',
  '--junitxml', '--junit-xml', '--log-file', '--result-log', '--cov-report',
  '-vettool', '--vettool', '-modfile', '--modfile', '--manifest-path', '--target-dir',
  '-overlay', '--overlay', '-ldflags', '--ldflags', '-gcflags', '--gcflags', '-asmflags', '--asmflags',
  '--script-shell', '--node-options', '--prefix', '--dir', '--userconfig', '--cwd',
  '-f', '--file', '-i', '-b', '--output-junit', '--test-dir', '--settings',
  '-gs', '--global-settings', '--gradle-user-home', '--project-dir', '--build-file',
  '--settings-file', '--results-directory', '--logger', '--diag', '--collect',
  '--output', '--artifacts-path', '-dargline',
  '--cache-dir', '--store-dir', '--globalconfig',
  '--coverage.reportsdirectory', '--coverage.directory', '--coveragedirectory', '--coverage-directory',
])
const CODE_EVAL_FLAG_PREFIXES = [
  '--outputfile', '--output-file=', '--watch', '--watchall=', '--update', '--browser=', '--browser.',
  '--execargv=', '--exec-argv=',
  '-e=', '--eval=', '--exec=', '-exec=', '-p=', '--print=', '--plugin=',
  '--inspect=', '--inspect-brk=', '--inspect-wait=',
  '-o=', '--override-ini=', '--config=', '--require=', '--import=', '--loader=', '--experimental-loader=',
  '--setupfiles=', '--setupfilesafterenv=', '--globalsetup=', '--globalteardown=',
  '--setup-files=', '--setup-files-after-env=', '--global-setup=', '--global-teardown=',
  '--preload=', '--test-preload=', '--conftest=', '-r=', '-c=', '-b=',
  '-toolexec=', '--toolexec=', '--init-script=', '/p:', '/property:', '-p:', '-property:', '--property=',
  '-l:', '-l=', '-d:', '-d=', '-r:', '-dargline=', '-dargline:',
  '--reporter=', '--reporters=', '--test-reporter=', '--test-reporter-destination=', '--merge-reports=',
  '--testresultsprocessor=', '--test-results-processor=', '--runner=', '--testrunner=', '--test-runner=',
  '--moduleloader=', '--module-loader=', '--watchplugins=', '--watch-plugins=', '--resolver=',
  '--prettierpath=', '--prettier-path=', '--snapshotresolver=', '--snapshot-resolver=',
  '--snapshotserializers=', '--snapshot-serializers=', '--transform=', '--preset=',
  '--root=', '--rootdir=', '--environment=', '--testenvironment=', '--testsequencer=',
  '--dependencyextractor=', '--coverage.provider=', '--coverage.customprovidermodule=',
  '--workspace=', '--confcutdir=', '--basetemp=',
  '--junitxml=', '--junit-xml=', '--log-file=', '--result-log=', '--cov-report=',
  '-vettool=', '--vettool=', '-modfile=', '--modfile=', '--manifest-path=', '--target-dir=',
  '-overlay=', '--overlay=', '-ldflags=', '--ldflags=', '-gcflags=', '--gcflags=', '-asmflags=', '--asmflags=',
  '--script-shell=', '--node-options=', '--prefix=', '--dir=', '--userconfig=', '--cwd=',
  '-f=', '--file=', '-i=', '--output-junit=', '--test-dir=', '--settings=', '--settings:',
  '-gs=', '--global-settings=', '--gradle-user-home=', '--project-dir=', '--build-file=',
  '--settings-file=', '--results-directory=', '--results-directory:',
  '--logger=', '--logger:', '--diag=', '--diag:', '--collect=', '--collect:',
  '--output=', '--artifacts-path=',
  '--cache-dir=', '--store-dir=', '--globalconfig=',
  '--coverage.reportsdirectory=', '--coverage.directory=', '--coveragedirectory=', '--coverage-directory=',
] as const

const NODE_TEST_BOOLEAN_FLAGS = new Set([
  '--test',
  '--test-only',
  '--test-force-exit',
  '--experimental-strip-types',
  '--enable-source-maps',
  '--no-warnings',
  '--experimental-test-coverage',
])

const NODE_TEST_VALUE_FLAGS = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-concurrency',
  '--test-shard',
  '--test-timeout',
])

function isSafeNodeTestTarget(rawTarget: string): boolean {
  const inspected = inspectWindowsPathPrefix(rawTarget)
  if (inspected.isUnsafeDevice || inspected.isUnc || inspected.hasNtfsAds || inspected.isDriveRelative) return false
  const posixTarget = toPosixSlashes(inspected.normalizedPath)
  if (posixTarget.length === 0 || posixTarget.startsWith('/') || isWindowsDrivePath(posixTarget)) return false
  const rawSegments = posixTarget.split('/').filter(seg => seg.length > 0 && seg !== '.')
  if (rawSegments.some(seg => seg === '..')) return false
  const normalized = posixPath.normalize(posixTarget)
  if (normalized === '..' || normalized.startsWith('../')) return false
  return isTestFilePath(normalized)
}

function isPureNodeTestCommand(tokens: readonly string[], lowerTokens: readonly string[]): boolean {
  let sawTestFlag = false
  let afterDoubleDash = false
  const targets: string[] = []
  for (let i = 1; i < tokens.length; i += 1) {
    const raw = tokens[i]
    const lower = lowerTokens[i]
    if (raw === undefined || lower === undefined) continue
    if (!afterDoubleDash && lower === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && lower.startsWith('-')) {
      if (lower === '--test') {
        sawTestFlag = true
        continue
      }
      if (NODE_TEST_BOOLEAN_FLAGS.has(lower)) {
        continue
      }
      const eqIdx = lower.indexOf('=')
      if (eqIdx > 0) {
        const flagName = lower.slice(0, eqIdx)
        if (NODE_TEST_VALUE_FLAGS.has(flagName)) continue
        return false
      }
      if (NODE_TEST_VALUE_FLAGS.has(lower)) {
        if (i + 1 >= tokens.length) return false
        i += 1
        continue
      }
      return false
    }
    targets.push(raw)
  }
  return sawTestFlag && targets.length > 0 && targets.every(isSafeNodeTestTarget)
}

function hasForbiddenShellSyntax(command: string): boolean {
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (ch === undefined) break
    const code = ch.charCodeAt(0)
    if (code < 0x20 || code === 0x7f) return true
    if (DISALLOWED_COMMAND_CHARS.has(ch)) return true
  }
  return false
}

const CTEST_SAFE_BOOLEAN_FLAGS = new Set([
  '-V', '-VV', '-Q', '-N',
  '--verbose', '--extra-verbose', '--quiet', '--show-only',
  '--output-on-failure', '--stop-on-failure', '--rerun-failed',
  '--no-compress-output', '--progress', '--print-labels',
])
const CTEST_SAFE_LONG_VALUE_FLAGS = new Set([
  '--tests-regex', '--exclude-regex', '--label-regex', '--label-exclude',
  '--timeout', '--parallel', '--test-load', '--repeat',
])
const CTEST_SAFE_CONFIG_RE = /^[A-Za-z0-9_.-]+$/u
const CTEST_SAFE_REGEX_VALUE_RE = /^[A-Za-z0-9_^.*+?[\]:/-]+$/u
const CTEST_SAFE_NUMERIC_RE = /^[0-9]+(?:\.[0-9]+)?$/u
const RUST_TEST_FILTER_RE = /^[A-Za-z_][A-Za-z0-9_:]*$/u
const PYTEST_NODE_SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_.\-[\]]*$/u

function isSafeRelativeRunnerPath(rawPath: string): boolean {
  const inspected = inspectWindowsPathPrefix(rawPath)
  if (inspected.isUnsafeDevice || inspected.isUnc || inspected.hasNtfsAds || inspected.isDriveRelative) return false
  const posix = toPosixSlashes(inspected.normalizedPath)
  if (posix.length === 0 || posix.startsWith('/') || isWindowsDrivePath(posix)) return false
  const segments = posix.split('/').filter(seg => seg.length > 0 && seg !== '.')
  if (segments.some(seg => seg === '..')) return false
  const normalized = posixPath.normalize(posix)
  return normalized !== '..' && !normalized.startsWith('../')
}

function isSafeRunnerPositionalArg(
  rawArg: string,
  allowRustFilter: boolean,
  allowPytestNodeId = false,
): boolean {
  if (rawArg === '--') return true
  if (rawArg === '~' || rawArg.startsWith('~/') || rawArg.startsWith('~\\')) return false
  if (URI_SCHEME_PREFIX.test(rawArg) || FILE_URI_PREFIX.test(rawArg)) return false
  if (allowRustFilter && RUST_TEST_FILTER_RE.test(rawArg)) return true
  if (allowPytestNodeId && rawArg.includes('::')) {
    const parts = rawArg.split('::')
    const filePart = parts[0]
    if (filePart === undefined || filePart.length === 0 || !isSafeRelativeRunnerPath(filePart)) return false
    for (let i = 1; i < parts.length; i += 1) {
      const seg = parts[i]
      if (seg === undefined || seg.length === 0 || seg.includes(':') || seg.includes('/') || seg.includes('\\')) {
        return false
      }
      if (!PYTEST_NODE_SEGMENT_RE.test(seg)) return false
    }
    return true
  }
  return isSafeRelativeRunnerPath(rawArg)
}

function isPureCtestCommand(tokens: readonly string[], lowerTokens: readonly string[]): boolean {
  for (let i = 1; i < tokens.length; i += 1) {
    const raw = tokens[i] ?? ''
    const lower = lowerTokens[i] ?? ''
    if (CTEST_SAFE_BOOLEAN_FLAGS.has(raw) || CTEST_SAFE_BOOLEAN_FLAGS.has(lower)) continue
    if (raw.startsWith('-C')) {
      const cfg = raw === '-C' ? (tokens[++i] ?? '') : raw.slice(2)
      if (cfg.length === 0 || cfg.startsWith('-') || !CTEST_SAFE_CONFIG_RE.test(cfg)) return false
      continue
    }
    if (raw.startsWith('-R') || raw.startsWith('-E') || raw.startsWith('-LE') || raw.startsWith('-L')) {
      const prefixLen = raw.startsWith('-LE') ? 3 : 2
      const val = raw.length === prefixLen ? (tokens[++i] ?? '') : raw.slice(prefixLen)
      if (val.length === 0 || val.startsWith('-') || !CTEST_SAFE_REGEX_VALUE_RE.test(val)) return false
      continue
    }
    if (raw.startsWith('-j')) {
      const val = raw === '-j' ? (tokens[++i] ?? '') : raw.slice(2)
      if (val.length === 0 || !CTEST_SAFE_NUMERIC_RE.test(val)) return false
      continue
    }
    const eqIdx = lower.indexOf('=')
    if (eqIdx > 0) {
      const flag = lower.slice(0, eqIdx)
      const val = raw.slice(eqIdx + 1)
      if (!CTEST_SAFE_LONG_VALUE_FLAGS.has(flag) || val.length === 0) return false
      if (val.startsWith('-')) return false
      continue
    }
    if (CTEST_SAFE_LONG_VALUE_FLAGS.has(lower)) {
      const val = tokens[++i] ?? ''
      if (val.length === 0 || val.startsWith('-')) return false
      continue
    }
    return false
  }
  return true
}

/**
 * Determine whether a single shell command is a strict, unchained, whitelisted test runner invocation.
 * Rejects chaining, piping, redirection, subshells, env expansion, newlines, code-eval/config flags,
 * workspace-escaping paths, and arbitrary binaries.
 * @param command - Raw command string passed to a process execution tool.
 * @returns True only when the command strictly matches a whitelisted test runner invocation.
 */
export function isPureTestCommand(command: string): boolean {
  const trimmed = command.trim()
  if (trimmed.length === 0 || hasForbiddenShellSyntax(trimmed)) return false
  const tokens = tokenizeSegment(trimmed)
  if (tokens.length === 0) return false

  const lowerTokens = tokens.map(token => token.toLowerCase())
  const t0 = lowerTokens[0] ?? ''
  const t1 = lowerTokens[1] ?? ''
  const t2 = lowerTokens[2] ?? ''

  if (t0 === 'ctest') return isPureCtestCommand(tokens, lowerTokens)
  if (t0 === 'node') return isPureNodeTestCommand(tokens, lowerTokens)

  const isPytest = t0 === 'pytest'
    || ((t0 === 'python' || t0 === 'python3') && t1 === '-m' && t2 === 'pytest')
    || (t0 === 'uv' && t1 === 'run' && t2 === 'pytest')
    || (t0 === 'npx' && t1 === 'pytest')
  const isCargo = t0 === 'cargo' && t1 === 'test'
  const isDotnet = t0 === 'dotnet' && t1 === 'test'

  for (let i = 1; i < lowerTokens.length; i += 1) {
    const token = lowerTokens[i] ?? ''
    const rawToken = tokens[i] ?? ''
    if (token.startsWith('-')) {
      if (isPytest && rawToken === '-s') continue
      if (token === '-s' || token.startsWith('-s=') || /^-s.+/u.test(token)) return false
      if (isDotnet && (token === '-l' || token === '-d' || token === '-r' || /^-(?:l|d).+/u.test(token))) return false
      if (CODE_EVAL_FLAGS.has(token)) return false
      if (CODE_EVAL_FLAG_PREFIXES.some(prefix => token.startsWith(prefix))) return false
      if (/^-(?:c|e|r|p|o|w|u|f|i|b).+/u.test(token)) return false
      continue
    }
    if (!isSafeRunnerPositionalArg(rawToken, isCargo, isPytest)) return false
  }

  if (t0 === 'vitest') return t1 !== 'watch' && t1 !== 'ui'
  if (t0 === 'pytest' || t0 === 'jest') return true
  if ((t0 === 'go' || t0 === 'cargo' || t0 === 'dotnet' || t0 === 'mvn' || t0 === 'gradle' || t0 === './gradlew') && t1 === 'test') {
    return true
  }
  if ((t0 === 'python' || t0 === 'python3') && t1 === '-m' && t2 === 'pytest') return true
  if (t0 === 'uv' && t1 === 'run' && t2 === 'pytest') return true
  if ((t0 === 'pnpm' || t0 === 'npm' || t0 === 'yarn') && (t1 === 'test' || (t1 === 'run' && t2 === 'test'))) return true
  if (t0 === 'pnpm' && t1 === 'exec' && (t2 === 'vitest' || t2 === 'jest')) {
    return t2 !== 'vitest' || (lowerTokens[3] !== 'watch' && lowerTokens[3] !== 'ui')
  }
  if (t0 === 'npx' && (t1 === 'vitest' || t1 === 'jest' || t1 === 'pytest')) {
    return t1 !== 'vitest' || (t2 !== 'watch' && t2 !== 'ui')
  }
  return false
}

/**
 * Extract the primary command string when invoking a direct synchronous process execution tool (`bash`, `pwsh`).
 * Rejects interactive PTY/terminal streams (`terminal_send`) and background/detached jobs because
 * protected file verification runs upon synchronous tool settlement.
 * @param toolName - Invoked tool name.
 * @param args - Tool arguments object.
 * @returns Single command text string, if applicable.
 */
export function extractCommandTextFromArgs(toolName: string, args: unknown): string | undefined {
  const normalized = toolName.trim().toLowerCase()
  if (normalized !== 'bash' && normalized !== 'pwsh') return undefined
  if (!isPlainRecord(args)) return undefined
  if (args.run_in_background === true || args.background === true || args.detached === true) return undefined
  if (args.sandbox_permissions !== undefined) return undefined
  const raw = args.command
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : undefined
}

/**
 * Report truly unexpected fallback errors in headless practice helpers without `ctx`,
 * while keeping benign expected errno/JSON fallback paths silent.
 */
export function reportPracticeUnexpectedFallback(
  scope: string,
  error: unknown,
  allowedCodes?: ReadonlySet<string>,
): void {
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
  if (code !== undefined && allowedCodes?.has(code) === true) return
  if (allowedCodes === undefined && error instanceof SyntaxError) return
  console.warn(`practice: unexpected ${scope} fallback (${error instanceof Error ? error.message : String(error)})`)
}

/**
 * Determine whether updating `current` to `(nextProtectedGlobs, nextAllowGlobs)` relaxes
 * an already-active `'protected-core'` boundary (removing any protected glob or adding
 * a new allow exception) and therefore requires explicit user confirmation.
 * @param current - Existing root-session boundary state.
 * @param nextProtectedGlobs - Proposed normalized `protectedGlobs`.
 * @param nextAllowGlobs - Proposed normalized `allowGlobs`.
 * @returns True when the proposed update narrows protection or widens `allowGlobs`.
 */
export function isBoundaryRelaxation(
  current: PracticeBoundaryState,
  nextProtectedGlobs: readonly string[],
  nextAllowGlobs: readonly string[],
): boolean {
  if (current.mode !== 'protected-core') return false
  const nextProtected = new Set(nextProtectedGlobs)
  for (const existingProtected of current.protectedGlobs) {
    if (!nextProtected.has(existingProtected)) return true
  }
  const existingAllowed = new Set(current.allowGlobs)
  for (const proposedAllow of nextAllowGlobs) {
    if (!existingAllowed.has(proposedAllow)) return true
  }
  return false
}
