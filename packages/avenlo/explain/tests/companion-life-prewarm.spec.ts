import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  inferCategoryFromToolName,
  mergeSearchKeywords,
  SEARCH_TOOL_DESCRIPTION,
  SEARCH_TOOL_PARAMETERS,
} from '../src/tool-deferral-catalog.ts'
import AvenloToolDeferralService, { detectPlainLanguageToolPrewarm, searchDeferredTools } from '../src/tool-deferral.ts'

class MockAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const simpleOutput = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } } as const,
  render: () => [{ type: 'text' as const, text: 'ok' }],
}

const makeStubTool = (name: string) => defineTool({
  name,
  description: `Tool ${name}`,
  parameters: {},
  output: simpleOutput,
  execute: () => Promise.resolve({ ok: true }),
})

describe('plain-language prewarm rule for avenlo_companion_life', () => {
  it('pre-warms avenlo_companion_life on Chinese promises and vows', () => {
    const positiveZhPromises = [
      '我答应你今晚十一点前一定睡觉',
      '答应你以后按时吃早饭',
      '我承诺这周坚持锻炼三次',
      '我保证明天不拖延了',
      '拉钩，周末一起把这章看完',
      '说好了明天早上七点打卡',
      '我们约定好了每天背单词',
      '下次一定早点休息',
      '以后一定好好照顾自己',
      '帮我记下这个承诺',
      '记下我们今天的约定',
      '看看我之前立下的承诺',
      '看看我们的约定还有哪些',
      '今天终于兑现了我的承诺',
      '兑现上次的约定啦',
      '不好意思，我没做到之前的承诺',
      '抱歉，上次那个约定我没做到',
    ]

    for (const phrase of positiveZhPromises) {
      expect(detectPlainLanguageToolPrewarm(phrase), phrase).toContain('avenlo_companion_life')
    }
  })

  it('pre-warms avenlo_companion_life on Chinese companion diary, schedule, and dayplan requests', () => {
    const positiveZhLife = [
      '帮我写一篇今天的日记',
      '写个日记记录今天',
      '看看今天的日记',
      '看看你的日程安排',
      '看看你平时的作息',
      '看看今天的复盘',
      '今日日程都有什么安排',
      '帮我看看明日计划',
      '搭子日记里写了什么',
      '看看搭子的作息和日程',
      '搭子承诺和约定清单',
    ]

    for (const phrase of positiveZhLife) {
      expect(detectPlainLanguageToolPrewarm(phrase), phrase).toContain('avenlo_companion_life')
    }
  })

  it('pre-warms avenlo_companion_life on English personal promises and companion life requests', () => {
    const positiveEn = [
      'I promise I will go to sleep before midnight tonight',
      'I promise you I will finish my workout',
      'promise you I will drink more water',
      'Show me my promises',
      'I want to keep my promise',
      'Read the companion diary from yesterday',
      'Check the companion schedule for today',
      'Update the companion dayplan',
      'Review our companion promise list',
    ]

    for (const phrase of positiveEn) {
      expect(detectPlainLanguageToolPrewarm(phrase), phrase).toContain('avenlo_companion_life')
    }
  })

  it('never false-triggers on JS/TS Promise or coding discussions', () => {
    const negativeCodePhrases = [
      'Fix Promise.all rejection in TypeScript',
      'new Promise((resolve) => setTimeout(resolve, 100))',
      'Explain how async/await and promise chains work',
      'Why does my promise chain reject without calling .catch()?',
      'My promise resolves before the React component state updates',
      'Handle reject/resolve cleanly in Promise.race',
      'Return a Promise<string> from this helper function',
      'Debug unhandled promise rejection in Node.js',
      'What is a promise in JavaScript?',
      '用 React 写一个日记组件',
      '帮我排查 Promise.all 并发报错',
      '用 async/await 重构这个 Promise 回调',
    ]

    for (const phrase of negativeCodePhrases) {
      expect(detectPlainLanguageToolPrewarm(phrase), phrase).not.toContain('avenlo_companion_life')
    }
  })

  it('keeps avenlo_companion_life deferred on Promise coding messages and promotes it on user vows', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    for (const name of ['read', 'edit', 'avenlo_companion_life']) {
      ctx.tools.register(makeStubTool(name))
    }
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)
    try {
      const agent = await loop.create(SessionId('companion-life-prewarm-root'), { provider: 'mock', model: 'mock' })
      expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_companion_life')

      agent.session.append('user/message', {
        id: 'u-code' as never,
        role: 'user',
        content: [{ type: 'text', text: 'Fix Promise.all rejection in TypeScript' }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_companion_life')

      agent.session.append('user/message', {
        id: 'u-vow' as never,
        role: 'user',
        content: [{ type: 'text', text: '我答应你今晚一定早睡' }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      expect(ctx.tools.schemas(agent).map(s => s.name)).toContain('avenlo_companion_life')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('surfaces QQ tools in catalog, category metadata, search description, and high-precision prewarm rules', async () => {
    expect(SEARCH_TOOL_DESCRIPTION).toContain('QQ/发消息')
    expect(SEARCH_TOOL_PARAMETERS.category.description).not.toBe('分类。')
    expect(SEARCH_TOOL_PARAMETERS.category.description).toContain('companion')
    expect(SEARCH_TOOL_PARAMETERS.category.description).toContain('QQ')

    expect(inferCategoryFromToolName('avenlo_qq_send')).toBe('companion')
    expect(inferCategoryFromToolName('avenlo_qq_list_contacts')).toBe('companion')

    const entries = [
      {
        name: 'avenlo_qq_send',
        category: inferCategoryFromToolName('avenlo_qq_send'),
        description: '向指定 QQ 好友或群发送消息。',
        keywords: mergeSearchKeywords('avenlo_qq_send'),
        parametersSummary: '(targetType, targetId, text)',
        activated: false,
      },
      {
        name: 'avenlo_qq_list_contacts',
        category: inferCategoryFromToolName('avenlo_qq_list_contacts'),
        description: '查询 QQ 好友与群聊联系人列表。',
        keywords: mergeSearchKeywords('avenlo_qq_list_contacts'),
        parametersSummary: '(query?)',
        activated: false,
      },
    ]
    const sendHits = searchDeferredTools(entries, '发QQ', { category: 'companion' })
    expect(sendHits.map(h => h.name)).toContain('avenlo_qq_send')
    const contactHits = searchDeferredTools(entries, '查QQ联系人', { category: 'companion' })
    expect(contactHits.map(h => h.name)).toContain('avenlo_qq_list_contacts')

    for (const phrase of [
      '帮我发QQ给张三说晚点到',
      '发个QQ告诉他明天开会',
      '查一下最新的QQ消息',
      '看看我的QQ好友列表',
      '发到QQ群里通知大家',
      '帮我查QQ联系人',
    ]) {
      const prewarmed = detectPlainLanguageToolPrewarm(phrase)
      expect(prewarmed, phrase).toContain('avenlo_qq_send')
      expect(prewarmed, phrase).toContain('avenlo_qq_list_contacts')
    }

    for (const negative of [
      '打开 https://mail.qq.com/login 看一下',
      '帮我解析 qq.json 配置文件',
      '给子代理发消息问一下进度',
      'Fix send_message handler in TypeScript',
      '帮我发QQ邮箱给同事',
      '发QQ邮件确认一下合同',
      '发QQ音乐链接听听',
      '写QQ空间日志记录一下',
      '发QQ号给我记一下',
      '发QQ群公告通知放假',
      '发QQ截图看看报错',
      '发QQ会员续费提醒',
      '发 QQ 邮箱附件给我',
    ]) {
      const prewarmed = detectPlainLanguageToolPrewarm(negative)
      expect(prewarmed, negative).not.toContain('avenlo_qq_send')
      expect(prewarmed, negative).not.toContain('avenlo_qq_list_contacts')
    }

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    for (const name of ['read', 'edit', 'avenlo_qq_send', 'avenlo_qq_list_contacts']) {
      ctx.tools.register(makeStubTool(name))
    }
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)
    try {
      const agent = await loop.create(SessionId('qq-prewarm-root'), { provider: 'mock', model: 'mock' })
      expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_qq_send')

      agent.session.append('user/message', {
        id: 'u-qq-neg' as never,
        role: 'user',
        content: [{ type: 'text', text: '帮我解析 qq.json 里的字段' }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_qq_send')

      agent.session.append('user/message', {
        id: 'u-qq-mail-neg' as never,
        role: 'user',
        content: [{ type: 'text', text: '帮我发QQ邮箱给产品经理' }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_qq_send')
      expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_qq_list_contacts')

      agent.session.append('user/message', {
        id: 'u-qq-pos' as never,
        role: 'user',
        content: [{ type: 'text', text: '帮我发个QQ给小明说今晚聚餐' }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      const activeNames = ctx.tools.schemas(agent).map(s => s.name)
      expect(activeNames).toContain('avenlo_qq_send')
      expect(activeNames).toContain('avenlo_qq_list_contacts')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
