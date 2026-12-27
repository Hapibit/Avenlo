/** Regression checks for plugin-manager portaled menu anchor visibility (V-06). */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const pageCss = readFileSync(
  fileURLToPath(new URL('../src/client/PluginManagerPage.module.css', import.meta.url)),
  'utf8',
)
const workspaceCss = readFileSync(
  fileURLToPath(new URL('../src/client/MyPluginsWorkspace.module.css', import.meta.url)),
  'utf8',
)

function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = source.match(new RegExp(`^${escaped}\\s*\\{([^}]+)\\}`, 'm'))
  if (match === null) throw new Error(`Missing rule for ${selector}`)
  return match[1]!
}

describe('plugin-manager portaled menu anchor containment (V-06)', () => {
  it('omits size/inline-size container containment on ancestors of portaled menus', () => {
    const pageRule = ruleBody(pageCss, '.page')
    const pageBarRule = ruleBody(pageCss, '.pageBody > .pageBar')
    const navShellRule = ruleBody(workspaceCss, '.navigationShell')

    expect(pageRule).not.toMatch(/\bcontainer(?:-type)?\s*:/)
    expect(pageBarRule).not.toMatch(/\bcontainer(?:-type)?\s*:/)
    expect(navShellRule).not.toMatch(/\bcontainer(?:-type)?\s*:/)
  })

  it('sizes workspace bar and workspace grid to 100% without relying on page cqw', () => {
    const workspaceBar = ruleBody(pageCss, '.pageBody > .pageBar.pageBarWorkspace')
    const workspaceGrid = ruleBody(pageCss, '.pageBody > .myWorkspace')

    expect(workspaceBar).toContain('width: 100%;')
    expect(workspaceBar).not.toContain('cqw')
    expect(workspaceGrid).toContain('width: 100%;')
    expect(workspaceGrid).not.toContain('cqw')
  })

  it('collapses narrow header toolbar labels via media query without plugin-page-bar containment', () => {
    expect(pageCss).not.toContain('@container plugin-page-bar')
    expect(pageCss).toContain('@media (max-width: 599px)')
  })

  it('preserves scroll-state containers that do not impose layout containment', () => {
    const scrollList = ruleBody(workspaceCss, '.scrollList')
    expect(scrollList).toContain('container-type: scroll-state;')
  })
})
