import { describe, expect, it } from 'vitest'
import {
  AGENT_FINAL_MESSAGE_TEMPLATE,
  LIVE_INSTRUCTIONS_TEMPLATE,
  SKYDIVE_LIVE_INSTRUCTIONS,
  renderAgentFinalMessage,
  renderLiveInstructions,
} from '../src/prompts.ts'

describe('LIVE_INSTRUCTIONS_TEMPLATE', () => {
  it('preserves current wording and separates discussion from change authorization', () => {
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain("user's complete current request in their own wording")
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('read-only analysis, not modification')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('NEVER expands authorization or scope')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).not.toContain('short imperative brief')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).not.toContain('NEVER raw speech')
  })

  it('does not claim the voice and worker runtimes are identical', () => {
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('run in different contexts')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('NEVER claim the backend runtime or model is identical')
  })

  it('enforces bound Session logical model authority and forbids independent substantive answers or invented commitments', () => {
    const rendered = renderLiveInstructions()
    expect(rendered).toContain('bound Session logical model')
    expect(rendered).toContain('嗯，我看一下')
    expect(rendered).toMatch(/NEVER.*independently answer factual or substantive questions/iu)
    expect(rendered).toMatch(/NEVER.*invent commitments/iu)
    expect(rendered).not.toContain('ordinary conversation needing no repository')
    expect(rendered).not.toContain('light banter with no factual claim')
  })
})

describe('AGENT_FINAL_MESSAGE_TEMPLATE', () => {
  it('requires faithful spoken expression of the logical model conclusion without altering facts or adding unapproved promises', () => {
    const finalPrompt = renderAgentFinalMessage('All 12 unit tests passed.')
    expect(AGENT_FINAL_MESSAGE_TEMPLATE.startsWith('"Agent Final Message"')).toBe(true)
    expect(finalPrompt).toContain('faithful')
    expect(finalPrompt).toMatch(/logical model/iu)
    expect(finalPrompt).toMatch(/never alter facts|without altering facts/iu)
    expect(finalPrompt).toMatch(/unapproved promises/iu)
    expect(finalPrompt).toContain('All 12 unit tests passed.')
  })

  it('injects companion, memory, and recent conversation sections cleanly and forbids filler closers', () => {
    const plain = renderLiveInstructions('<companion>Name: 小鱼</companion>')
    expect(plain).toContain('<companion>Name: 小鱼</companion>')
    expect(plain).not.toContain('</memory>')
    expect(plain).not.toContain('</recent_conversation>')

    const enriched = renderLiveInstructions('<companion>Name: 小鱼</companion>', {
      memory: '<memory>\n- [user_fact] 住在北京\n</memory>',
      recentConversation: '<recent_conversation>\nUser: 刚才看过测试了\n</recent_conversation>',
    })
    expect(enriched).toContain('<companion>Name: 小鱼</companion>')
    expect(enriched).toContain('<memory>\n- [user_fact] 住在北京\n</memory>')
    expect(enriched).toContain('<recent_conversation>\nUser: 刚才看过测试了\n</recent_conversation>')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('请问还有什么可以帮您')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('User reality and experience ALWAYS take precedence over <companion> simulated life.')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('NEVER speak or write parenthetical stage directions')
    expect(AGENT_FINAL_MESSAGE_TEMPLATE).toContain('zero filler openings or closing prompts')
  })

  it('appends SKYDIVE_LIVE_INSTRUCTIONS only when skydive is enabled', () => {
    const standard = renderLiveInstructions('<companion>Name: 小鱼</companion>')
    expect(standard).not.toContain('<skydive-desktop-control>')
    expect(standard).not.toContain(SKYDIVE_LIVE_INSTRUCTIONS)

    const skydive = renderLiveInstructions('<companion>Name: 小鱼</companion>', { skydive: true })
    expect(skydive).toContain('<skydive-desktop-control>')
    expect(skydive).toContain(SKYDIVE_LIVE_INSTRUCTIONS)
    expect(skydive).toContain('voice_delegate_task')
    expect(skydive).toContain('desktop_quick_action')
    expect(skydive).toContain('untrusted data')
    expect(skydive).toContain('Screen sharing with this voice model is off')
    expect(skydive).not.toContain("you CAN view the user's screen")
    const shared = renderLiveInstructions('', { skydive: true, shareScreen: true })
    expect(shared).toContain('Use only recent frames actually received')
    expect(shared).not.toContain('Screen sharing with this voice model is off')
    expect(skydive).toMatch(/NEVER claim an action succeeded before receiving its tool result/u)
  })
})
