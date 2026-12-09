import { mountWorkingDirectoryFixture } from '../../subagent/tests/working-directory-fixture.ts'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SubagentRuntime, { DEFAULT_LIGHT_TIER_MAX_TOKENS } from '@deepseek-ai/dsh-subagent'
import type { SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as mock from './scripted-provider.ts'
import * as tool from '../src/index.ts'
import { resolveDelegationTier } from '../src/model-selection.ts'
import { callSubagent, modelSelectionSetupAgent, ownContext, setup, text } from './harness.ts'

const FULL_REASONING = {
  efforts: [
    { id: ReasoningEffortId('low'), name: 'Low' },
    { id: ReasoningEffortId('medium'), name: 'Medium' },
    { id: ReasoningEffortId('high'), name: 'High' },
    { id: ReasoningEffortId('xhigh'), name: 'Extra High' },
  ],
  defaultEffort: ReasoningEffortId('high'),
} as const

const BINARY_REASONING = {
  efforts: [
    { id: ReasoningEffortId('low'), name: 'Low' },
    { id: ReasoningEffortId('high'), name: 'High' },
  ],
  defaultEffort: ReasoningEffortId('high'),
} as const

describe('dsh-tool-subagent cost-tier routing', () => {
  it('exposes optional tier enum with orchestrator guidance when costTierRouting or tierRoutes is configured', async () => {
    const ctx = await setup({ provider: 'mock', costTierRouting: true })
    const schema = ctx.tools.schemas().find(entry => entry.name === 'subagent')!
    const props = (schema.parameters as {
      properties?: Record<string, { enum?: string[]; description?: string }>
    }).properties ?? {}

    expect(Object.keys(props).sort()).toEqual(['cwd', 'description', 'prompt', 'tier'])
    expect(props['tier']?.enum).toEqual(['light', 'standard', 'heavy'])
    expect(props['tier']?.description).toContain('light')
    expect(props['tier']?.description).toContain('standard')
    expect(props['tier']?.description).toContain('heavy')

    const configuredCtx = await setup({
      provider: 'mock',
      tierRoutes: { light: { provider: 'alpha', model: 'fast-model' } },
    })
    const configuredSchema = configuredCtx.tools.schemas().find(entry => entry.name === 'subagent')!
    const configuredProps = (configuredSchema.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect(Object.keys(configuredProps).sort()).toEqual(['cwd', 'description', 'prompt', 'tier'])
  })

  it('rejects tier calls when cost-tier routing is disabled and rejects invalid tier names', async () => {
    const disabledCtx = await setup({ provider: 'mock' })
    const denied = await callSubagent(disabledCtx, {
      description: 'scan files',
      prompt: 'list files',
      tier: 'light',
    })
    expect(denied.isError).toBe(true)
    expect(text(denied)).toContain('child cost-tier routing is disabled for this tool instance')

    const enabledCtx = await setup({ provider: 'mock', costTierRouting: true })
    const invalid = await callSubagent(enabledCtx, {
      description: 'scan files',
      prompt: 'list files',
      tier: 'ultra',
    })
    expect(invalid.isError).toBe(true)
    expect(text(invalid)).toMatch(/must be one of.*"light".*"standard".*"heavy"/)

    expect(() => resolveDelegationTier({ tier: 'ultra' }, true)).toThrow('light, standard, heavy')
    expect(() => resolveDelegationTier({ tier: 123 }, true)).toThrow('light, standard, heavy')
    expect(() => resolveDelegationTier({ tier: 'light' }, false)).toThrow('disabled for this tool instance')
  })

  it('rejects costTierRouting or tierRoutes at mount when provider lacks agentOptions capability', async () => {
    await expect(setup(
      { provider: 'mock', costTierRouting: true, maxDepth: 'provider-managed' },
      { capabilities: { agentOptions: false } },
    )).rejects.toThrow('provider "mock" does not support child cost-tier routing')

    await expect(setup(
      {
        provider: 'mock',
        tierRoutes: { light: { provider: 'alpha', model: 'fast-model' } },
        maxDepth: 'provider-managed',
      },
      { capabilities: { agentOptions: false } },
    )).rejects.toThrow('provider "mock" does not support child cost-tier routing')
  })

  it('validates malformed tierRoutes when apply() is called directly', async () => {
    const ctx = ownContext(new Context())
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)

    await expect(tool.apply(ctx, {
      provider: 'unused',
      tierRoutes: { light: { provider: '' } },
    })).rejects.toThrow('tierRoutes.light.provider must be non-empty')

    await expect(tool.apply(ctx, {
      provider: 'unused',
      tierRoutes: { standard: { model: '' } },
    })).rejects.toThrow('tierRoutes.standard.model must be non-empty')

    await expect(tool.apply(ctx, {
      provider: 'unused',
      tierRoutes: { heavy: { reasoningEffort: ReasoningEffortId('') } },
    })).rejects.toThrow('tierRoutes.heavy.reasoningEffort must be non-empty')

    await expect(tool.apply(ctx, {
      provider: 'unused',
      tierRoutes: { light: { maxTokens: 0 } },
    })).rejects.toThrow('tierRoutes.light.maxTokens must be a positive safe integer')
  })

  it('routes light, standard, and heavy tiers using built-in downgrades and preserves omission', async () => {
    const requests: SubagentStartRequest[] = []
    const ctx = await setup({
      provider: 'mock',
      costTierRouting: true,
    }, { onStart: (request) => { requests.push(request) } })
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([], FULL_REASONING))
    const parent = modelSelectionSetupAgent(ctx)
    ;(parent as { options: Agent['options'] }).options = {
      provider: 'alpha',
      model: 'parent-model',
      reasoningEffort: ReasoningEffortId('high'),
      maxTokens: 16_384,
    }

    const omitted = await callSubagent(ctx, { description: 'inherit', prompt: 'p0' }, { agent: parent })
    expect(omitted.isError).toBe(false)
    expect(requests[0]?.agentOptions).toBeUndefined()
    expect(requests[0]?.maxSteps).toBeUndefined()

    const light = await callSubagent(ctx, { description: 'search', prompt: 'p1', tier: 'light' }, { agent: parent })
    expect(light.isError).toBe(false)
    expect(requests[1]?.agentOptions).toEqual({
      provider: 'alpha',
      model: 'parent-model',
      reasoningEffort: 'low',
      maxTokens: DEFAULT_LIGHT_TIER_MAX_TOKENS,
    })
    expect(requests[1]?.maxSteps).toBe(16)

    const standard = await callSubagent(ctx, { description: 'implement', prompt: 'p2', tier: 'standard' }, { agent: parent })
    expect(standard.isError).toBe(false)
    expect(requests[2]?.agentOptions).toEqual({
      provider: 'alpha',
      model: 'parent-model',
      reasoningEffort: 'medium',
      maxTokens: 16_384,
    })
    expect(requests[2]?.maxSteps).toBe(32)

    const heavy = await callSubagent(ctx, { description: 'review', prompt: 'p3', tier: 'heavy' }, { agent: parent })
    expect(heavy.isError).toBe(false)
    expect(requests[3]?.agentOptions).toEqual({
      provider: 'alpha',
      model: 'parent-model',
      reasoningEffort: 'high',
      maxTokens: 16_384,
    })
    expect(requests[3]?.maxSteps).toBe(64)
  })

  it('applies configured tierRoutes and lets explicit caller provider/model/effort take precedence', async () => {
    const requests: SubagentStartRequest[] = []
    const ctx = await setup({
      provider: 'mock',
      withModelSelection: true,
      tierRoutes: {
        light: {
          provider: 'alpha',
          model: 'fast-model',
          reasoningEffort: ReasoningEffortId('low'),
          maxTokens: 2_048,
        },
        heavy: {
          provider: 'alpha',
          model: 'selected-model',
          reasoningEffort: ReasoningEffortId('xhigh'),
        },
      },
    }, { onStart: (request) => { requests.push(request) } })
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([], FULL_REASONING))
    const parent = modelSelectionSetupAgent(ctx)
    ;(parent as { options: Agent['options'] }).options = {
      provider: 'alpha',
      model: 'parent-model',
      reasoningEffort: ReasoningEffortId('high'),
    }

    // Tier route applied directly when no explicit override is supplied.
    const light = await callSubagent(ctx, {
      description: 'inventory',
      prompt: 'scan files',
      tier: 'light',
    }, { agent: parent })
    expect(light.isError).toBe(false)
    expect(requests[0]?.agentOptions).toEqual({
      provider: 'alpha',
      model: 'fast-model',
      reasoningEffort: 'low',
      maxTokens: 2_048,
    })

    // Unconfigured standard tier falls back cleanly without Schemastery materializing {}.
    const standard = await callSubagent(ctx, {
      description: 'scoped edit',
      prompt: 'edit file',
      tier: 'standard',
    }, { agent: parent })
    expect(standard.isError).toBe(false)
    expect(requests[1]?.agentOptions).toEqual({
      provider: 'alpha',
      model: 'parent-model',
      reasoningEffort: 'medium',
    })

    // Explicit provider + model + reasoning_effort override tierRoutes.light.
    const overridden = await callSubagent(ctx, {
      description: 'explicit override',
      prompt: 'use custom route',
      tier: 'light',
      provider: 'alpha',
      model: 'allowed-model',
      reasoning_effort: 'high',
    }, { agent: parent })
    expect(overridden.isError).toBe(false)
    expect(requests[2]?.agentOptions).toEqual({
      provider: 'alpha',
      model: 'allowed-model',
      reasoningEffort: 'high',
      maxTokens: 2_048,
    })

    // Explicit route override without reasoning_effort clears tier's effort.
    const routeOnlyOverride = await callSubagent(ctx, {
      description: 'route override',
      prompt: 'switch route',
      tier: 'light',
      provider: 'alpha',
      model: 'child-model',
    }, { agent: parent })
    expect(routeOnlyOverride.isError).toBe(false)
    expect(requests[3]?.agentOptions).toEqual({
      provider: 'alpha',
      model: 'child-model',
      maxTokens: 2_048,
    })
  })

  it('enforces modelSelectionPolicy on tier-routed delegations while keeping omitted tier inheritance usable', async () => {
    let starts = 0
    const ctx = await setup({
      provider: 'mock',
      withModelSelection: true,
      tierRoutes: {
        light: { provider: 'beta', model: 'unapproved-fast' },
        standard: { provider: 'alpha', model: 'allowed-model' },
      },
    }, { onStart: () => { starts += 1 } })
    ctx.llm.registerAdapter(['alpha', 'beta'], new MockAdapter([], FULL_REASONING))
    const parent = modelSelectionSetupAgent(ctx)
    ;(parent as { options: Agent['options'] }).options = {
      provider: 'deployment-provider',
      model: 'deployment-model',
      reasoningEffort: ReasoningEffortId('high'),
    }

    // Disallowed tierRoutes.light is rejected by Session policy before start.
    const blockedLight = await callSubagent(ctx, {
      description: 'blocked light',
      prompt: 'scan',
      tier: 'light',
    }, { agent: parent })
    expect(blockedLight.isError).toBe(true)
    expect(text(blockedLight)).toContain('beta/unapproved-fast')
    expect(text(blockedLight)).toContain('is not allowed for this Session')
    expect(starts).toBe(0)

    // Disallowed parent route selected via heavy tier is also enforced against policy.
    const blockedHeavy = await callSubagent(ctx, {
      description: 'blocked heavy',
      prompt: 'audit',
      tier: 'heavy',
    }, { agent: parent })
    expect(blockedHeavy.isError).toBe(true)
    expect(text(blockedHeavy)).toContain('deployment-provider/deployment-model')
    expect(starts).toBe(0)

    // Allowlisted tierRoutes.standard succeeds.
    const allowedStandard = await callSubagent(ctx, {
      description: 'allowed standard',
      prompt: 'implement',
      tier: 'standard',
    }, { agent: parent })
    expect(allowedStandard.isError).toBe(false)
    expect(starts).toBe(1)

    // Omitted tier still preserves pure inheritance outside allowlist.
    const pureInherit = await callSubagent(ctx, {
      description: 'pure inherit',
      prompt: 'do work',
    }, { agent: parent })
    expect(pureInherit.isError).toBe(false)
    expect(starts).toBe(2)
  })

  it('enforces preflightChildLlmRoute on tier routes and degrades gracefully only for unsupported synthesized efforts', async () => {
    const requests: SubagentStartRequest[] = []
    const ctx = await setup({
      provider: 'mock',
      costTierRouting: true,
      tierRoutes: {
        heavy: {
          provider: 'alpha',
          model: 'parent-model',
          reasoningEffort: ReasoningEffortId('xhigh'),
        },
        light: {
          provider: 'missing-provider',
          model: 'missing-model',
        },
      },
    }, { onStart: (request) => { requests.push(request) } })
    // Adapter only supports 'low' and 'high' (no 'medium' or 'xhigh').
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([], BINARY_REASONING))
    const parent = modelSelectionSetupAgent(ctx)
    ;(parent as { options: Agent['options'] }).options = {
      provider: 'alpha',
      model: 'parent-model',
      reasoningEffort: ReasoningEffortId('high'),
    }

    // Missing provider in tierRoutes fails preflight before child creation.
    const missing = await callSubagent(ctx, {
      description: 'bad provider',
      prompt: 'p',
      tier: 'light',
    }, { agent: parent })
    expect(missing.isError).toBe(true)
    expect(text(missing)).toContain('no adapter registered for provider "missing-provider"')

    // Explicitly configured unsupported effort in tierRoutes.heavy fails loud!
    const badEffort = await callSubagent(ctx, {
      description: 'bad tier effort',
      prompt: 'p',
      tier: 'heavy',
    }, { agent: parent })
    expect(badEffort.isError).toBe(true)
    expect(text(badEffort)).toContain('does not support reasoning effort "xhigh"')
    expect(requests).toHaveLength(0)

    // Built-in synthesized 'medium' on 'standard' falls back to validated baseline 'high' on low/high-only adapters.
    const fallbackStandard = await callSubagent(ctx, {
      description: 'standard fallback',
      prompt: 'p',
      tier: 'standard',
    }, { agent: parent })
    expect(fallbackStandard.isError).toBe(false)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.agentOptions).toEqual({
      provider: 'alpha',
      model: 'parent-model',
      reasoningEffort: 'high',
    })
  })

  it('respects provider-owned agentRouteDefaults without leaking parent reasoning effort on tier calls', async () => {
    const requests: SubagentStartRequest[] = []
    const ctx = await setup({
      provider: 'mock',
      costTierRouting: true,
      maxDepth: 'provider-managed',
    }, {
      agentRouteDefaults: { provider: 'alpha', model: 'child-model' },
      onStart: (request) => { requests.push(request) },
    })
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([]))
    const parent = modelSelectionSetupAgent(ctx)
    ;(parent as { options: Agent['options'] }).options = {
      provider: 'alpha',
      model: 'parent-model',
      reasoningEffort: ReasoningEffortId('high'),
    }

    const result = await callSubagent(ctx, {
      description: 'provider defaults light',
      prompt: 'scan',
      tier: 'light',
    }, { agent: parent })
    expect(result.isError).toBe(false)
    expect(requests[0]?.agentOptions).toEqual({
      provider: 'alpha',
      model: 'child-model',
      maxTokens: DEFAULT_LIGHT_TIER_MAX_TOKENS,
    })
  })

  it('rejects tier routes requiring preflight when the llm service is absent', async () => {
    const ctx = ownContext(new Context())
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await mock.mountScriptedProvider(ctx, { name: 'mock' })
    await ctx.plugin(tool, {
      provider: 'mock',
      tierRoutes: { light: { provider: 'alpha', model: 'fast-model' } },
    })

    const parentId = SessionId('no-llm-parent')
    const parent = {
      id: parentId,
      options: { provider: 'alpha', model: 'parent-model' },
      session: Session.create(parentId),
    } as Agent
    const result = await callSubagent(ctx, {
      description: 'no llm',
      prompt: 'scan',
      tier: 'light',
    }, { agent: parent })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('`llm` service is unavailable')
  })

  it('forwards explicit maxSteps and maxIdenticalToolRepeats config overrides and rejects invalid limits', async () => {
    const requests: SubagentStartRequest[] = []
    const ctx = await setup({
      provider: 'mock',
      costTierRouting: true,
      maxSteps: 10,
      maxIdenticalToolRepeats: 4,
    }, { onStart: (request) => { requests.push(request) } })
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([], FULL_REASONING))
    const parent = modelSelectionSetupAgent(ctx)
    ;(parent as { options: Agent['options'] }).options = {
      provider: 'alpha',
      model: 'parent-model',
      reasoningEffort: ReasoningEffortId('high'),
    }

    const explicit = await callSubagent(ctx, { description: 'bounded', prompt: 'p0' }, { agent: parent })
    expect(explicit.isError).toBe(false)
    expect(requests[0]?.maxSteps).toBe(10)
    expect(requests[0]?.maxIdenticalToolRepeats).toBe(4)

    // Explicit config.maxSteps overrides tier default (16 -> 10).
    const tiered = await callSubagent(ctx, { description: 'bounded light', prompt: 'p1', tier: 'light' }, { agent: parent })
    expect(tiered.isError).toBe(false)
    expect(requests[1]?.maxSteps).toBe(10)
    expect(requests[1]?.maxIdenticalToolRepeats).toBe(4)

    const validationCtx = ownContext(new Context())
    await validationCtx.plugin(SessionProjectionRegistry)
    await validationCtx.plugin(SystemPrompt)
    await validationCtx.plugin(ToolRuntime)
    await mountWorkingDirectoryFixture(validationCtx)
    await validationCtx.plugin(SubagentRuntime)

    await expect(tool.apply(validationCtx, { provider: 'unused', maxSteps: 0 }))
      .rejects.toThrow('subagent maxSteps must be a positive safe integer')
    await expect(tool.apply(validationCtx, { provider: 'unused', maxIdenticalToolRepeats: -2 }))
      .rejects.toThrow('subagent maxIdenticalToolRepeats must be a positive safe integer')
  })
})
