import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import {
  compileGlob,
  evaluatePathProtection,
  findMatchingGlob,
  normalizeGlobList,
  normalizeGlobPattern,
  withPracticeFsProbeCache,
} from '../src/matcher.ts'
import { PracticeError } from '../src/types.ts'
import { resolvePracticeStoreDir } from '../src/store.ts'

describe('@deepseek-ai/dsh-avenlo-practice glob ReDoS, caching, and path safety', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prevents exponential backtracking (ReDoS) in both compileGlob and findMatchingGlob', () => {
    const deepNonMatch = `${Array.from({ length: 24 }, (_, i) => `seg${i}`).join('/')}/leaf.txt`
    const adversarialGlobs = [
      '**/**/**/**/**/**/**/**/**/secret.ts',
      '**/*/**/**/*/**/**/*/**/**/config.json',
      'a/{b,c}/**/**/**/**/target.pem',
    ]

    for (const glob of adversarialGlobs) {
      compileGlob(glob).test('warmup/leaf.txt')
    }
    findMatchingGlob('warmup/leaf.txt', adversarialGlobs)

    const started = performance.now()
    for (const glob of adversarialGlobs) {
      expect(compileGlob(glob).test(deepNonMatch)).toBe(false)
    }
    for (let i = 0; i < 2_000; i += 1) {
      expect(findMatchingGlob(deepNonMatch, adversarialGlobs)).toBeUndefined()
    }
    const elapsedMs = performance.now() - started
    expect(elapsedMs).toBeLessThan(35)
  })

  it('accurately evaluates braces, dir/**, **/*.ext, Windows backslashes, and in-place glob array updates', () => {
    expect(findMatchingGlob('secrets', ['secrets/**'])).toBe('secrets/**')
    expect(findMatchingGlob('secrets/nested/token.txt', ['secrets/**'])).toBe('secrets/**')
    expect(findMatchingGlob('secrets-other/a.txt', ['secrets/**'])).toBeUndefined()

    expect(findMatchingGlob('root.pem', ['**/*.pem'])).toBe('**/*.pem')
    expect(findMatchingGlob('a/b/c/cert.pem', ['**/*.pem'])).toBe('**/*.pem')

    expect(findMatchingGlob('src/sub/entry.tsx', ['{src,lib}/**/*.{ts,tsx}'])).toBe('{src,lib}/**/*.{ts,tsx}')
    expect(findMatchingGlob('other/sub/entry.tsx', ['{src,lib}/**/*.{ts,tsx}'])).toBeUndefined()

    if (process.platform === 'win32') {
      expect(findMatchingGlob('.\\SRC\\Config\\Dev.JSON', ['**/config/*.json'])).toBe('**/config/*.json')
    }

    const mutableGlobs = ['src/**']
    expect(findMatchingGlob('notes/guide.md', mutableGlobs)).toBeUndefined()
    mutableGlobs.push('notes/**')
    expect(findMatchingGlob('notes/guide.md', mutableGlobs)).toBe('notes/**')
  })

  it('escapes literal braces/quantifiers, supports nested and >64-branch braces, cleans empty branches, seals slash bypasses, and rejects leading !', () => {
    // 1. Literal braces & regex quantifier protection (no SyntaxError and no quantifier misinterpretation).
    const literalRegex = compileGlob('foo{bar}.ts', false)
    expect(literalRegex.test('foo{bar}.ts')).toBe(true)
    expect(literalRegex.test('foobar.ts')).toBe(false)
    expect(findMatchingGlob('a/x{bar}y.ts', ['a/*{bar}*.ts'])).toBe('a/*{bar}*.ts')
    expect(findMatchingGlob('a/x{2}.ts', ['a/?{2}.ts'])).toBe('a/?{2}.ts')
    expect(findMatchingGlob('a/xx.ts', ['a/?{2}.ts'])).toBeUndefined()
    expect(compileGlob('a/?{2}.ts', false).test('a/xx.ts')).toBe(false)

    // 2. Nested brace consistency (<=64 and >64 branches never throw SyntaxError).
    const nestedGlob = '{src/{a,b},lib}/*.ts'
    expect(findMatchingGlob('src/a/app.ts', [nestedGlob])).toBe(nestedGlob)
    expect(findMatchingGlob('src/b/app.ts', [nestedGlob])).toBe(nestedGlob)
    expect(findMatchingGlob('lib/util.ts', [nestedGlob])).toBe(nestedGlob)
    expect(findMatchingGlob('src/c/app.ts', [nestedGlob])).toBeUndefined()
    expect(compileGlob(nestedGlob, false).test('src/a/app.ts')).toBe(true)
    expect(compileGlob(nestedGlob, false).test('src/c/app.ts')).toBe(false)

    const nestedWithLiteralBrace = '{foo{bar},baz}.ts'
    expect(findMatchingGlob('foo{bar}.ts', [nestedWithLiteralBrace])).toBe(nestedWithLiteralBrace)
    expect(findMatchingGlob('baz.ts', [nestedWithLiteralBrace])).toBe(nestedWithLiteralBrace)

    const largeNestedGlob = '{a,{b,c}}/{d,e}/{f,g}/{h,i}/{j,k}/{l,m}.ts' // 3 * 2^5 = 96 > 64 branches
    expect(compileGlob(largeNestedGlob, false).test('c/e/g/i/k/m.ts')).toBe(true)
    expect(compileGlob(largeNestedGlob, false).test('c/e/g/i/k/z.ts')).toBe(false)
    expect(findMatchingGlob('b/d/f/h/j/l.ts', [largeNestedGlob])).toBe(largeNestedGlob)
    expect(findMatchingGlob('b/d/f/h/j/z.ts', [largeNestedGlob])).toBeUndefined()

    // 3. Empty branch re-normalization (`{a,}/b.ts`, `src/{a,}/b.ts`, `src/{a,}`).
    expect(findMatchingGlob('b.ts', ['{a,}/b.ts'])).toBe('{a,}/b.ts')
    expect(findMatchingGlob('a/b.ts', ['{a,}/b.ts'])).toBe('{a,}/b.ts')
    expect(compileGlob('{a,}/b.ts', false).test('b.ts')).toBe(true)
    expect(findMatchingGlob('src/b.ts', ['src/{a,}/b.ts'])).toBe('src/{a,}/b.ts')
    expect(findMatchingGlob('src', ['src/{a,}'])).toBe('src/{a,}')

    // 4. Trailing slash, redundant slash, and /./ protection bypasses sealed; dotfiles preserved.
    expect(findMatchingGlob('secrets/', ['**/secrets'])).toBe('**/secrets')
    expect(findMatchingGlob('src//secret.ts', ['src/*.ts'])).toBe('src/*.ts')
    expect(findMatchingGlob('src/./secret.ts/', ['src/*.ts'])).toBe('src/*.ts')
    expect(findMatchingGlob('src/.env/', ['src/.env'])).toBe('src/.env')
    expect(findMatchingGlob('.env/', ['.env'])).toBe('.env')

    // 5. Leading `!` negation syntax rejected explicitly to prevent silent misconfiguration.
    expect(() => normalizeGlobPattern('!src/core/**')).toThrow(PracticeError)
    expect(() => normalizeGlobList([' !secrets/**'])).toThrow(/不支持前导 "!"/u)
  })

  it('reuses scoped FS probe cache across batch evaluations and tracks DSH_HOME changes cleanly', () => {
    const root = mkdtempSync(join(tmpdir(), 'avenlo-practice-cache-'))
    tempDirs.push(root)
    mkdirSync(join(root, 'src', 'core'), { recursive: true })
    writeFileSync(join(root, 'src', 'core', 'secret.ts'), 'export const s = 1\n', 'utf8')
    writeFileSync(join(root, 'src', 'core', 'open.ts'), 'export const o = 1\n', 'utf8')

    const verdicts = withPracticeFsProbeCache(() => [
      evaluatePathProtection('src/core/secret.ts', root, ['src/**/secret.ts'], []),
      evaluatePathProtection('src/core/open.ts', root, ['src/**/secret.ts'], []),
    ])
    expect(verdicts[0]?.protected).toBe(true)
    expect(verdicts[1]?.protected).toBe(false)

    const prevHome = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = join(root, 'home-a')
      const dirA = resolvePracticeStoreDir()
      expect(resolvePracticeStoreDir()).toBe(dirA)
      process.env.DSH_HOME = join(root, 'home-b')
      const dirB = resolvePracticeStoreDir()
      expect(dirB).not.toBe(dirA)
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    }
  })

  it('matches inline ** glob patterns in O(N*M) linear time without exponential backtracking', () => {
    const p10 = `${'a**'.repeat(10)}b`
    const p20 = `${'a**'.repeat(20)}b`
    findMatchingGlob('warmup', [p10, p20])

    const t10 = performance.now()
    expect(findMatchingGlob('a'.repeat(40), [p10])).toBeUndefined()
    expect(performance.now() - t10).toBeLessThan(2)

    const t20 = performance.now()
    expect(findMatchingGlob('a'.repeat(60), [p20])).toBeUndefined()
    expect(performance.now() - t20).toBeLessThan(2)

    expect(findMatchingGlob('a/x/ab', ['a**b'])).toBe('a**b')
    expect(findMatchingGlob('src/sub/foo-123-bar.ts', ['src/**/foo**bar.ts'])).toBe('src/**/foo**bar.ts')
    expect(findMatchingGlob('src/foo/x/bar/baz', ['src/foo**bar/**'])).toBe('src/foo**bar/**')
  })

  it('evaluates >64-branch brace patterns with multiple inline ** in linear NFA time without ReDoS', () => {
    const adversarialBraceGlob = `${'{a,a}'.repeat(7)}${'a**'.repeat(6)}b`
    const adversarialInput = `aaaaaaa${'a'.repeat(34)}c`
    findMatchingGlob('warmup', [adversarialBraceGlob])

    const started = performance.now()
    expect(findMatchingGlob(adversarialInput, [adversarialBraceGlob])).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(5)

    // Matching semantics on >64-branch brace + inline ** and directory /** / **/ patterns.
    expect(findMatchingGlob('aaaaaaa' + 'a'.repeat(34) + 'b', [adversarialBraceGlob])).toBe(adversarialBraceGlob)
    expect(findMatchingGlob('aaaaaaa' + 'ax/y' + 'a'.repeat(5) + 'b', [adversarialBraceGlob])).toBe(adversarialBraceGlob)

    const largeSlashGlob = '{a,{b,c}}/{d,e}/{f,g}/{h,i}/{j,k}/{l,m}/**/*.ts'
    expect(findMatchingGlob('c/e/g/i/k/m/deep/file.ts', [largeSlashGlob])).toBe(largeSlashGlob)
    expect(findMatchingGlob('c/e/g/i/k/m/file.ts', [largeSlashGlob])).toBe(largeSlashGlob)
    expect(findMatchingGlob('c/e/g/i/k/z/file.ts', [largeSlashGlob])).toBeUndefined()

    const largeEmptyBranchGlob = '{a,}/{b,c}/{d,e}/{f,g}/{h,i}/{j,k}/{l,m}.ts'
    expect(findMatchingGlob('b/d/f/h/j/l.ts', [largeEmptyBranchGlob])).toBe(largeEmptyBranchGlob)
    expect(findMatchingGlob('a/c/e/g/i/k/m.ts', [largeEmptyBranchGlob])).toBe(largeEmptyBranchGlob)
    expect(findMatchingGlob('x/c/e/g/i/k/m.ts', [largeEmptyBranchGlob])).toBeUndefined()
  })
})
