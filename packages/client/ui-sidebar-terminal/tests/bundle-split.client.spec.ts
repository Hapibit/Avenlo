import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const packageRoot = resolve(import.meta.dirname, '..')
const entryPath = join(packageRoot, 'lib/client.js')
const entryMapPath = join(packageRoot, 'lib/client.js.map')
const terminalPath = join(packageRoot, 'lib/client.terminal.js')
const terminalMapPath = join(packageRoot, 'lib/client.terminal.js.map')

// Both unminified (`require.async("...")`) and minified (`e.async(\`...\`)`) bundles are supported.
const ASYNC_CHUNK_CALL = /\b[A-Za-z_$][\w$]*\.async\((["'`])(\.\/client[^"'`\/]*\.js)\1\)/gu
const SYNC_CHUNK_CALL = /(?<![.\w$])[A-Za-z_$][\w$]*\((["'`])(\.\/client[^"'`\/]*\.js)\1\)/gu

describe('terminal client artifacts', () => {
  it.skipIf(!existsSync(entryPath))('keeps xterm outside the startup bundle', () => {
    expect(existsSync(terminalPath)).toBe(true)
    const entry = readFileSync(entryPath, 'utf8')
    const terminal = readFileSync(terminalPath, 'utf8')
    expect([...entry.matchAll(ASYNC_CHUNK_CALL)].map(match => match[2]))
      .toEqual(['./client.terminal.js'])
    expect([...entry.matchAll(SYNC_CHUNK_CALL)].map(match => match[2]))
      .toEqual([])
    expect([...terminal.matchAll(SYNC_CHUNK_CALL)].map(match => match[2]))
      .toEqual([])
    expect(entry).not.toContain('/@xterm+xterm@')
    expect(entry).not.toContain('CoreBrowserTerminal')
    expect(entry).not.toContain('xterm-viewport')
    if (existsSync(entryMapPath)) expect(readFileSync(entryMapPath, 'utf8')).not.toContain('/@xterm+xterm@')
    expect(terminal).toContain('CoreBrowserTerminal')
    expect(terminal).toContain('xterm-viewport')
    const terminalSources = existsSync(terminalMapPath)
      ? `${terminal}\n${readFileSync(terminalMapPath, 'utf8')}`
      : terminal
    expect(terminalSources).toContain('/@xterm+xterm@')
  })
})
