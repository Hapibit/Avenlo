/**
 * Static preset prompt & tool-table freeze verification for `packages/bundle/web-app`.
 *
 * Ensures:
 * 1. `packages/bundle/web-app/avenlo.patch.yml` matches single-source `scripts/sync-preset-prompts.ts`.
 * 2. Shipped 0.4 presets (`standard`, `chat`, `ptc`, `minimal`, `cordis`) carry zero retired
 *    pedagogy modules or dynamic tool-loader rows and prompts.
 * 3. `preset-standard` vs `preset-chat` static separation holds cleanly after applying
 *    `./avenlo.patch.yml` as the final `dsh.bundle.patch` overlay.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { applyEntryPatches, parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import {
  resolveCompactSpec,
  resolveConfig as resolveCompactionBasicConfig,
  resolveTargetPolicy,
} from '../../../compaction/compaction-basic/src/config.ts'
import {
  resolveConfig as resolveToolResultPrunerConfig,
  ToolResultPruner,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { Config as ImageOffloadConfig } from '../../../compaction/compaction-image-offload/src/index.ts'
import { resolveImageOffloadConfig } from '../../../compaction/compaction-image-offload/src/image-offload.ts'
import { Config as SubagentToolConfig } from '@deepseek-ai/dsh-tool-subagent'
import { Config as SubagentControlConfig } from '@deepseek-ai/dsh-tool-subagent-control'
import {
  EXPECTED_DEPLOYMENT_PERSONA_PREFIX,
  EXPECTED_PRESET_PERSONA_PREFIXES,
  findPresetPromptSyncViolations,
} from '../../../../scripts/sync-preset-prompts.ts'

const webAppRoot = fileURLToPath(new URL('..', import.meta.url))
const baseRoot = resolve(webAppRoot, '../base')
const dshRoot = resolve(webAppRoot, '../../..')

const RETIRED_SLUGS = [
  ['avenlo', 'practice'].join('-'),
  ['teaching', 'policy'].join('-'),
  ['pedagogy', 'bridge'].join('-'),
  ['avenlo', 'practice', 'boundary'].join('_'),
  ['avenlo', 'tool', 'deferral'].join('-'),
  ['tool', 'deferral'].join('-'),
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getRecordList(value: unknown): ReadonlyArray<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function loadMergedWebAppEntries(): {
  readonly patchFiles: readonly string[]
  readonly rawYamls: readonly string[]
  readonly byId: ReadonlyMap<string, Record<string, unknown>>
} {
  const manifest = JSON.parse(readFileSync(resolve(webAppRoot, 'package.json'), 'utf8')) as {
    readonly dsh?: { readonly bundle?: { readonly patch?: readonly string[] } }
  }
  const patchFiles = manifest.dsh?.bundle?.patch ?? []
  const baseRaw = readFileSync(resolve(baseRoot, 'cordis.patch.yml'), 'utf8')
  const rawYamls: string[] = []
  const allPatches: PatchOptions[] = [...(parseEntryYaml(baseRaw) as PatchOptions[])]
  for (const rel of patchFiles) {
    const raw = readFileSync(resolve(webAppRoot, rel), 'utf8')
    rawYamls.push(raw)
    allPatches.push(...(parseEntryYaml(raw) as PatchOptions[]))
  }
  const { data } = applyEntryPatches([], allPatches)
  const byId = new Map<string, Record<string, unknown>>()
  for (const entry of data) {
    if (isRecord(entry) && typeof entry['id'] === 'string') {
      byId.set(entry['id'], entry)
    }
  }
  return { patchFiles, rawYamls, byId }
}

describe('web-app static preset prompts & tool-table freeze', () => {
  it('keeps avenlo.patch.yml personaPrefix synchronized with scripts/sync-preset-prompts.ts', () => {
    expect(findPresetPromptSyncViolations(dshRoot)).toEqual([])
    expect(EXPECTED_DEPLOYMENT_PERSONA_PREFIX).toContain('operating in Avenlo')
    expect(EXPECTED_PRESET_PERSONA_PREFIXES.standard).toContain('focused engineering')
    expect(EXPECTED_PRESET_PERSONA_PREFIXES.chat).toContain('warm companion')
    for (const slug of RETIRED_SLUGS) {
      expect(EXPECTED_DEPLOYMENT_PERSONA_PREFIX).not.toContain(slug)
      for (const prompt of Object.values(EXPECTED_PRESET_PERSONA_PREFIXES)) {
        expect(prompt).not.toContain(slug)
      }
    }
  })

  it('keeps all web-app patches free of retired practice and dynamic tool-loader entries', () => {
    const { patchFiles, rawYamls } = loadMergedWebAppEntries()
    expect(patchFiles.at(-1)).toBe('./avenlo.patch.yml')
    const mergedRaw = rawYamls.join('\n')
    for (const slug of RETIRED_SLUGS) {
      expect(mergedRaw, `unexpected retired slug "${slug}" in web-app patches`).not.toContain(slug)
    }
  })

  it('freezes standard vs chat static preset prompts and tool tables cleanly', () => {
    const asString = (value: unknown): string => (typeof value === 'string' ? value : '')
    const { byId } = loadMergedWebAppEntries()

    const systemPromptConfig = byId.get('system-prompt')?.['config']
    expect(isRecord(systemPromptConfig)).toBe(true)
    if (isRecord(systemPromptConfig)) {
      expect(systemPromptConfig['includeHarnessIdentity']).toBe(false)
      const deploymentPersona = asString(systemPromptConfig['personaPrefix'])
      expect(deploymentPersona).toContain('## Tools & Routing')
      expect(deploymentPersona).toContain('Call only tools in the active catalog')
      expect(deploymentPersona).toContain('`pwsh`/`bash`')
      expect(deploymentPersona).not.toContain('<tool_routing>')
      expect(deploymentPersona).not.toContain('directly available on Turn 1')
      expect(deploymentPersona).not.toContain('avenlo_kb_')
      expect(deploymentPersona).not.toContain('session_search')
      expect(deploymentPersona).not.toContain('avenlo_observe_act')
      expect(deploymentPersona).not.toContain('avenlo_browser_act')
      expect(deploymentPersona).not.toContain('avenlo_readonly_ptc')
    }

    const presetStandard = byId.get('preset-standard')
    expect(presetStandard).toBeDefined()
    const stdConfig = presetStandard?.['config']
    expect(isRecord(stdConfig)).toBe(true)
    const stdPlugins = getRecordList(isRecord(stdConfig) ? stdConfig['plugins'] : undefined)
    const stdPluginIds = new Set(stdPlugins.map(p => asString(p['id'])))
    expect(stdPluginIds.has('tool-fs')).toBe(true)
    expect(stdPluginIds.has('tool-fs-search')).toBe(true)
    expect(stdPluginIds.has('planning')).toBe(true)
    expect(stdPluginIds.has('compaction')).toBe(true)
    expect(stdPluginIds.has(['avenlo', 'tool', 'deferral'].join('-'))).toBe(false)

    const stdCompaction = stdPlugins.find(p => p['id'] === 'compaction')
    const stdCompactionChildren = getRecordList(stdCompaction?.['config'])
    const stdCompactionBasicCfg = stdCompactionChildren.find(p => p['id'] === 'compaction-basic')?.['config']
    expect(isRecord(stdCompactionBasicCfg)).toBe(true)
    const stdResolvedCompaction = resolveCompactionBasicConfig(
      BasicCompactionEngine.Config(stdCompactionBasicCfg as never),
    )
    expect(stdResolvedCompaction.preCompactRatio).toBe(0.86)
    expect(stdResolvedCompaction.includeFailedToolCalls).toBe(true)
    expect(stdResolvedCompaction.proactiveFold).toEqual({
      enabled: true,
      triggerRatio: 0.82,
      minSpanTokens: 8192,
      minToolCalls: 6,
      retainRecentSubtasks: 2,
    })
    for (const model of ['qwen3.8-omni-flash', 'qwen-plus', 'qwen-flash'] as const) {
      const targetPolicy = resolveTargetPolicy(stdResolvedCompaction, { provider: 'aliyun-bailian', model })
      const spec = resolveCompactSpec(targetPolicy, 1_000_000, 32_768)
      expect(spec.thresholdTokens).toBe(160_000)
      expect(spec.progressiveMaskTokens).toBe(128_000)
    }
    const stdPrunerCfg = stdCompactionChildren.find(p => p['id'] === 'tool-result-pruner')?.['config']
    expect(isRecord(stdPrunerCfg)).toBe(true)
    expect(resolveToolResultPrunerConfig(ToolResultPruner.Config(stdPrunerCfg as never))).toMatchObject({
      thresholdChars: 8192,
      headChars: 4096,
      tailChars: 1024,
      spillDir: 'auto',
    })

    const sessionTitleCfg = byId.get('session-title-llm')?.['config']
    expect(sessionTitleCfg).toEqual({
      targetWords: 5,
      targetCjkCharacters: 10,
      maxInputBytes: 4096,
      maxOutputTokens: 512,
      timeoutMs: 60000,
    })

    const presetChat = byId.get('preset-chat')
    expect(presetChat).toBeDefined()
    const chatConfig = presetChat?.['config']
    expect(isRecord(chatConfig)).toBe(true)
    const chatPlugins = getRecordList(isRecord(chatConfig) ? chatConfig['plugins'] : undefined)
    const chatPersona = chatPlugins.find(p => p['id'] === 'persona')
    const chatPersonaConfig = isRecord(chatPersona?.['config']) ? chatPersona['config'] : undefined
    expect(asString(chatPersonaConfig?.['prefix'])).toContain('Avenlo')
    expect(asString(chatPersonaConfig?.['prefix'])).not.toContain('DeepSeek')
    expect(chatPersonaConfig?.['complete']).not.toBe(true)
    expect(chatPersonaConfig?.['includeRuntimeContext']).toBe(true)

    const chatNativeRegistry = chatPlugins.find(p => p['id'] === 'tool-registry-native')
    const chatNativeConfig = isRecord(chatNativeRegistry?.['config']) ? chatNativeRegistry['config'] : undefined
    expect(chatNativeConfig?.['allow']).toBeUndefined()

    const chatCompaction = chatPlugins.find(p => p['id'] === 'compaction')
    const chatCompactionChildren = getRecordList(chatCompaction?.['config'])
    expect(chatCompactionChildren.some(p => p['id'] === 'tool-result-pruner')).toBe(true)
    const chatCompactionBasicCfg = chatCompactionChildren.find(p => p['id'] === 'compaction-basic')?.['config']
    expect(isRecord(chatCompactionBasicCfg)).toBe(true)
    const chatResolvedCompaction = resolveCompactionBasicConfig(
      BasicCompactionEngine.Config(chatCompactionBasicCfg as never),
    )
    expect(chatResolvedCompaction.preCompactRatio).toBe(0.86)
    expect(chatResolvedCompaction.includeFailedToolCalls).toBe(true)
    expect(chatResolvedCompaction.proactiveFold).toEqual({
      enabled: true,
      triggerRatio: 0.82,
      minSpanTokens: 8192,
      minToolCalls: 6,
      retainRecentSubtasks: 2,
    })
    for (const model of ['qwen3.8-omni-flash', 'qwen-plus', 'qwen-flash'] as const) {
      const targetPolicy = resolveTargetPolicy(chatResolvedCompaction, { provider: 'aliyun-bailian', model })
      const spec = resolveCompactSpec(targetPolicy, 1_000_000, 32_768)
      expect(spec.thresholdTokens).toBe(160_000)
      expect(spec.progressiveMaskTokens).toBe(128_000)
    }
    const chatRawPolicies = getRecordList(isRecord(chatCompactionBasicCfg) ? chatCompactionBasicCfg['modelPolicies'] : undefined)
    expect(chatRawPolicies.length).toBe(6)
    for (const policy of chatRawPolicies) {
      expect('retainRatio' in policy).toBe(false)
    }
  })

  it('composes preset-super-agent cleanly on 0.4 with validated compaction/subagent schemas and zero retired practice/workflow tokens', () => {
    const asString = (value: unknown): string => (typeof value === 'string' ? value : '')
    const { byId } = loadMergedWebAppEntries()

    const presetStandard = byId.get('preset-standard')
    const presetChat = byId.get('preset-chat')
    const presetSuperAgent = byId.get('preset-super-agent')
    const presetRegistry = byId.get('agent-preset-registry')
    expect(presetStandard).toBeDefined()
    expect(presetChat).toBeDefined()
    expect(presetSuperAgent).toBeDefined()
    expect(presetSuperAgent?.['name']).toBe('@deepseek-ai/dsh-agent-preset')
    const registryConfig = presetRegistry?.['config']
    expect(isRecord(registryConfig)).toBe(true)
    if (isRecord(registryConfig)) {
      expect(registryConfig['default']).toBe('super-agent')
    }

    const superConfig = presetSuperAgent?.['config']
    expect(isRecord(superConfig)).toBe(true)
    if (!isRecord(superConfig)) return
    expect(superConfig['id']).toBe('super-agent')
    expect(superConfig['order']).toBe(0)

    const superPlugins = getRecordList(superConfig['plugins'])
    const byPluginId = new Map(superPlugins.map(plugin => [asString(plugin['id']), plugin] as const))

    for (const requiredId of [
      'persona',
      'progress-updates',
      'agent-instructions',
      'time-context',
      'tool-bash',
      'tool-pwsh',
      'tool-fs',
      'tool-fs-search',
      'tool-jobs',
      'tool-schedule',
      'skill-filesystem',
      'tool-skill',
      'command-goal',
      'tool-goal',
      'planning',
      'compaction',
      'tool-subagent-control',
      'tool-subagent',
      'tool-subagent-fork',
      'tool-ask-user',
      'tool-todo',
      'tool-web',
      'tool-plugin-market',
    ]) {
      expect(byPluginId.has(requiredId), `preset-super-agent missing plugin "${requiredId}"`).toBe(true)
    }
    for (const prunedId of ['tool-cordis', 'present', 'tool-document', 'tool-plugin-manager']) {
      expect(byPluginId.has(prunedId), `preset-super-agent should prune non-essential plugin "${prunedId}"`).toBe(false)
    }

    const serializedSuperAgent = JSON.stringify(presetSuperAgent)
    for (const forbidden of [
      ...RETIRED_SLUGS,
      'practice',
      'workflow-ptc',
      'tool-workflow',
      'workflow',
    ]) {
      expect(serializedSuperAgent.toLowerCase(), `unexpected retired token "${forbidden}" in preset-super-agent`).not.toContain(forbidden)
    }

    const personaCfg = byPluginId.get('persona')?.['config']
    expect(isRecord(personaCfg)).toBe(true)
    const personaPrefix = isRecord(personaCfg) ? asString(personaCfg['prefix']) : ''
    expect(personaPrefix).toContain('Super Agent')
    expect(personaPrefix).toContain('`subagent`')
    expect(personaPrefix).toContain('`subagent_fork`')
    expect(personaPrefix).toContain('## Tools & Routing')
    expect(personaPrefix).toContain('Call only tools in the active catalog')
    expect(personaPrefix).toContain('`pwsh`/`bash`')
    expect(personaPrefix).not.toContain('<tool_routing>')
    expect(personaPrefix).not.toContain('directly available on Turn 1')
    expect(personaPrefix).not.toContain('avenlo_kb_')
    expect(personaPrefix).not.toContain('session_search')
    expect(personaPrefix).not.toContain('avenlo_observe_act')
    expect(personaPrefix).not.toContain('avenlo_browser_act')
    expect(personaPrefix).not.toContain('avenlo_readonly_ptc')

    const planningChildren = getRecordList(byPluginId.get('planning')?.['config'])
    const planModeCfg = planningChildren.find(child => child['id'] === 'plan-mode')?.['config']
    const planModeSection = isRecord(planModeCfg) ? asString(planModeCfg['section']) : ''
    expect(planModeSection).toContain('tool catalog stays the same')
    expect(planModeSection).not.toContain('avenlo_kb_')
    expect(planModeSection).not.toContain('avenlo_readonly_ptc')

    const skillFsCfg = byPluginId.get('skill-filesystem')?.['config']
    expect(isRecord(skillFsCfg)).toBe(true)
    expect(Array.isArray(isRecord(skillFsCfg) ? skillFsCfg['customSkillDirs'] : undefined)).toBe(true)

    const compactionChildren = getRecordList(byPluginId.get('compaction')?.['config'])
    const compactionBasicCfg = compactionChildren.find(child => child['id'] === 'compaction-basic')?.['config']
    expect(isRecord(compactionBasicCfg)).toBe(true)
    const parsedCompaction = BasicCompactionEngine.Config(compactionBasicCfg as never)
    const resolvedCompaction = resolveCompactionBasicConfig(parsedCompaction)
    expect(resolvedCompaction.thresholdRatio).toBe(0.9)
    expect(resolvedCompaction.progressiveMaskRatio).toBe(0.72)
    expect(resolvedCompaction.headroomTokens).toBe(24576)
    expect(resolvedCompaction.maxReservedCompletionTokens).toBe(32768)
    expect(resolvedCompaction.preCompactRatio).toBe(0.86)
    expect(resolvedCompaction.includeFailedToolCalls).toBe(true)
    expect(resolvedCompaction.proactiveFold).toEqual({
      enabled: true,
      triggerRatio: 0.82,
      minSpanTokens: 8192,
      minToolCalls: 6,
      retainRecentSubtasks: 2,
    })
    const rawModelPolicies = getRecordList(isRecord(compactionBasicCfg) ? compactionBasicCfg['modelPolicies'] : undefined)
    expect(rawModelPolicies.length).toBe(6)
    for (const policy of rawModelPolicies) {
      expect('retainRatio' in policy).toBe(false)
    }
    expect(resolvedCompaction.modelPolicies.length).toBe(6)
    for (const [provider, model, contextWindow, reservedMaxTokens, capThreshold, capMask, expectExactCap] of [
      ['aliyun-bailian', 'qwen3.8-omni-flash', 1_000_000, 32_768, 160_000, 128_000, true],
      ['aliyun-bailian', 'qwen-plus', 1_000_000, 32_768, 160_000, 128_000, true],
      ['aliyun-bailian', 'qwen-flash', 1_000_000, 32_768, 160_000, 128_000, true],
      ['aliyun-bailian', 'qwen-vl-max', 131_072, 8_192, 112_000, 92_000, false],
      ['deepseek-official', 'deepseek-flash', 128_000, 32_768, 112_000, 92_000, false],
      ['deepseek-official', 'deepseek-v4-flash', 128_000, 32_768, 112_000, 92_000, false],
    ] as const) {
      const targetPolicy = resolveTargetPolicy(resolvedCompaction, { provider, model })
      const spec = resolveCompactSpec(targetPolicy, contextWindow, reservedMaxTokens)
      expect(spec.thresholdTokens).toBeGreaterThan(0)
      expect(spec.progressiveMaskTokens).toBeGreaterThan(0)
      expect(spec.progressiveMaskTokens).toBeLessThan(spec.thresholdTokens)
      if (expectExactCap) {
        expect(spec.thresholdTokens).toBe(capThreshold)
        expect(spec.progressiveMaskTokens).toBe(capMask)
      } else {
        expect(spec.thresholdTokens).toBeLessThanOrEqual(capThreshold)
        expect(spec.progressiveMaskTokens).toBeLessThanOrEqual(capMask)
        const cappedSpec = resolveCompactSpec(targetPolicy, 256_000, reservedMaxTokens)
        expect(cappedSpec.thresholdTokens).toBe(capThreshold)
        expect(cappedSpec.progressiveMaskTokens).toBe(capMask)
      }
    }

    const prunerCfg = compactionChildren.find(child => child['id'] === 'tool-result-pruner')?.['config']
    expect(isRecord(prunerCfg)).toBe(true)
    const parsedPruner = ToolResultPruner.Config(prunerCfg as never)
    const resolvedPruner = resolveToolResultPrunerConfig(parsedPruner)
    expect(resolvedPruner).toMatchObject({
      thresholdChars: 8192,
      headChars: 4096,
      tailChars: 1024,
      spillDir: 'auto',
    })

    const subagentControlCfg = byPluginId.get('tool-subagent-control')?.['config']
    expect(SubagentControlConfig(subagentControlCfg as never)).toEqual({ interrupt: false })

    const subagentCfg = byPluginId.get('tool-subagent')?.['config']
    expect(isRecord(subagentCfg)).toBe(true)
    const parsedSubagent = SubagentToolConfig(subagentCfg as never)
    expect(parsedSubagent).toMatchObject({
      provider: 'spawn',
      toolName: 'subagent',
      modelSelection: true,
      modelDiscovery: true,
      maxDepth: 2,
    })

    const subagentForkCfg = byPluginId.get('tool-subagent-fork')?.['config']
    expect(isRecord(subagentForkCfg)).toBe(true)
    const parsedFork = SubagentToolConfig(subagentForkCfg as never)
    expect(parsedFork).toMatchObject({
      provider: 'fork',
      toolName: 'subagent_fork',
      maxDepth: 2,
    })

    const imageOffloadRow = byId.get('image-offload')
    expect(imageOffloadRow).toBeDefined()
    expect(imageOffloadRow?.['disabled']).not.toBe(true)
    const imageOffloadCfg = imageOffloadRow?.['config']
    expect(isRecord(imageOffloadCfg)).toBe(true)
    const validatedImageOffload = ImageOffloadConfig['~standard'].validate(imageOffloadCfg)
    expect('value' in validatedImageOffload).toBe(true)
    if ('value' in validatedImageOffload) {
      expect(resolveImageOffloadConfig(validatedImageOffload.value)).toEqual({
        maxRetainedImages: 6,
        offloadTargetImages: 2,
        protectRecentUserTurns: 2,
        protectRecentObservationSteps: 2,
      })
    }
  })

  it('defines preset-study-scaffold and preset-study-socratic with pedagogy prompts, full standard tools, and zero retired slugs', () => {
    const asString = (value: unknown): string => (typeof value === 'string' ? value : '')
    const { byId } = loadMergedWebAppEntries()

    const cases = [
      {
        rowId: 'preset-study-scaffold',
        id: 'study-scaffold',
        order: 2.1,
        mustContain: ['Guided Study mode', '3-Step Progressive Hint Ladder', 'Anti-Sycophancy', 'Graceful Escape Hatch', 'avenlo_kb_search', 'avenlo_explain_widget', 'FSRS'],
      },
      {
        rowId: 'preset-study-socratic',
        id: 'study-socratic',
        order: 2.2,
        mustContain: ['Socratic Study mode', 'Feynman teach-back', 'Anti-Sycophancy', 'Graceful Escape Hatch', 'avenlo_kb_search', 'avenlo_explain_widget', 'FSRS'],
      },
    ] as const

    for (const spec of cases) {
      const row = byId.get(spec.rowId)
      expect(row, `missing ${spec.rowId}`).toBeDefined()
      expect(row?.['name']).toBe('@deepseek-ai/dsh-agent-preset')
      const cfg = row?.['config']
      expect(isRecord(cfg)).toBe(true)
      if (!isRecord(cfg)) continue
      expect(cfg['id']).toBe(spec.id)
      expect(cfg['order']).toBe(spec.order)

      const plugins = getRecordList(cfg['plugins'])
      const byPluginId = new Map(plugins.map(plugin => [asString(plugin['id']), plugin] as const))
      for (const requiredId of [
        'persona',
        'tool-bash',
        'tool-pwsh',
        'tool-fs',
        'tool-fs-search',
        'tool-jobs',
        'tool-schedule',
        'skill-filesystem',
        'tool-skill',
        'command-goal',
        'tool-goal',
        'planning',
        'compaction',
        'tool-subagent-control',
        'tool-subagent',
        'tool-subagent-fork',
        'tool-ask-user',
        'tool-todo',
        'tool-web',
        'tool-cordis',
        'present',
        'tool-document',
        'tool-plugin-manager',
      ]) {
        expect(byPluginId.has(requiredId), `${spec.rowId} missing full standard plugin "${requiredId}"`).toBe(true)
      }

      const personaCfg = byPluginId.get('persona')?.['config']
      const prefix = isRecord(personaCfg) ? asString(personaCfg['prefix']) : ''
      for (const token of spec.mustContain) {
        expect(prefix, `${spec.rowId} persona missing "${token}"`).toContain(token)
      }
      const serialized = JSON.stringify(row)
      for (const slug of RETIRED_SLUGS) {
        expect(serialized, `${spec.rowId} leaked retired slug "${slug}"`).not.toContain(slug)
      }
    }

    // All shipped presets have strictly unique, monotonic orders with both study presets adjacent after chat
    // and upstream preset plugins preserved on order-only patches.
    const shippedPresets = [...byId.values()]
      .filter(entry => entry['name'] === '@deepseek-ai/dsh-agent-preset' && isRecord(entry['config']))
      .map((entry) => {
        const cfg = entry['config'] as Record<string, unknown>
        return {
          id: asString(cfg['id']),
          order: typeof cfg['order'] === 'number' ? cfg['order'] : Number.NaN,
          pluginCount: getRecordList(cfg['plugins']).length,
        }
      })
      .sort((a, b) => a.order - b.order)

    expect(shippedPresets.map(p => [p.id, p.order])).toEqual([
      ['super-agent', 0],
      ['standard', 1],
      ['chat', 2],
      ['study-scaffold', 2.1],
      ['study-socratic', 2.2],
      ['ptc', 3],
      ['minimal', 4],
      ['cordis', 5],
    ])
    for (const preset of shippedPresets) {
      expect(preset.pluginCount, `preset "${preset.id}" lost its plugins after overlay`).toBeGreaterThan(0)
    }
  })
})
