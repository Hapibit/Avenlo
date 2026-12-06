/** The experimental bundle must carry one parseable, explicit Team layer. */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as yaml from 'js-yaml'
import { Context } from '@deepseek-ai/cordis'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { interpolate, isJsExpr } from '../../../../vendor/loader/src/config/utils.ts'

interface PatchRow {
  id?: string
  disabled?: unknown
  insert?: PatchRow[]
  config?: unknown
}

function findDelegationChildren(rows: PatchRow[]): PatchRow[] {
  const queue = [...rows]
  while (queue.length > 0) {
    const row = queue.shift()
    if (row === undefined) continue
    if (row.id === 'delegation' && Array.isArray(row.config)) {
      return row.config as PatchRow[]
    }
    if (Array.isArray(row.insert)) queue.push(...row.insert)
    if (Array.isArray(row.config)) queue.push(...row.config as PatchRow[])
    else if (typeof row.config === 'object' && row.config !== null && 'plugins' in row.config) {
      const plugins = (row.config as { plugins?: unknown }).plugins
      if (Array.isArray(plugins)) queue.push(...plugins as PatchRow[])
    }
  }
  return []
}

describe('Agent Teams profile bundle', () => {
  it('declares a public parseable layer with Team-owned controls', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      private?: boolean
      publishConfig?: { access?: string }
      dependencies?: Record<string, string>
      dsh?: { bundle?: { patch?: string } }
    }
    expect(manifest.private).toBeUndefined()
    expect(manifest.publishConfig?.access).toBe('public')
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(manifest.dependencies).toMatchObject({
      '@deepseek-ai/dsh-experimental-agent-team': 'workspace:*',
      '@deepseek-ai/dsh-experimental-client-ui-agent-team': 'workspace:*',
      '@deepseek-ai/dsh-experimental-tool-agent-team': 'workspace:*',
    })

    const parsed = yaml.load(
      readFileSync(resolve(root, manifest.dsh!.bundle!.patch!), 'utf8'),
      { schema: entryListSchema },
    )
    expect(Array.isArray(parsed)).toBe(true)
    const patches = parsed as {
      id?: string
      disabled?: boolean
      config?: Record<string, unknown>
      insert?: { id?: string; name?: string; config?: Record<string, unknown> }[]
    }[]
    expect(patches.find(patch => patch.id === 'tool-subagent-control')).toMatchObject({ disabled: true })
    expect(patches.find(patch => patch.id === 'tool-subagent-list-agents')).toMatchObject({ disabled: true })
    expect(patches.find(patch => patch.id === 'tool-subagent')).toMatchObject({ disabled: true })
    expect(patches.find(patch => patch.id === 'tool-subagent-fork')).toMatchObject({ disabled: true })
    const inserted = patches.flatMap(patch => patch.insert ?? [])
    expect(inserted.find(entry => entry.id === 'agent-team')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-agent-team',
      config: { maxMembers: 8 },
    })
    expect(inserted.find(entry => entry.id === 'tool-agent-team')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-tool-agent-team',
      config: { freshProvider: 'spawn', forkProvider: 'fork' },
    })
    expect(inserted.find(entry => entry.id === 'ui-agent-team')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-client-ui-agent-team',
    })
  })

  it.each(['standard', 'ptc', 'cordis'] as const)(
    'gates web-app %s preset delegation subagent rows when agentTeams is active',
    (preset) => {
      const root = fileURLToPath(new URL('..', import.meta.url))
      const presetPath = resolve(root, `../../bundle/web-app/presets/${preset}.patch.yml`)
      const parsed = yaml.load(readFileSync(presetPath, 'utf8'), { schema: entryListSchema }) as PatchRow[]
      const delegationRows = findDelegationChildren(parsed)
      expect(delegationRows.length).toBeGreaterThan(0)

      const bareIds = ['tool-subagent-control', 'tool-subagent-list-agents', 'tool-subagent', 'tool-subagent-fork'] as const
      const withoutTeamCtx = new Context()
      const withTeamCtx = new Context()
      withTeamCtx.provide('agentTeams')
      withTeamCtx.set('agentTeams', {})

      for (const rowId of bareIds) {
        const row = delegationRows.find(entry => entry.id === rowId)
        expect(row, `${preset}: missing ${rowId}`).toBeDefined()
        expect(isJsExpr(row?.disabled), `${preset}: ${rowId} disabled must be !!js expression`).toBe(true)
        expect(interpolate(withoutTeamCtx, row?.disabled)).toBe(false)
        expect(interpolate(withTeamCtx, row?.disabled)).toBe(true)
      }

      if (preset === 'ptc') {
        expect(delegationRows.find(entry => entry.id === 'workflow-ptc')?.disabled).toBe(true)
        expect(delegationRows.find(entry => entry.id === 'tool-workflow')?.disabled).toBe(true)
      }
    },
  )
})
