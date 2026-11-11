/** 固定教学规则的独立内核入口；不创建状态域或改变工具权限。 */
import type { Context } from '@deepseek-ai/cordis'
import { TEACHING_POLICY_SECTION } from './index.ts'

export const name = 'teaching-policy'
export const inject = ['systemPrompt']

/** 自主练习与普通委托的固定规则；调用方不得把它改写成动态插件状态。 */
export const TEACHING_POLICY_TEXT = [
  '教学与委托规则：',
  '用户可以自由聊天、探索和委托工作；不要强迫课程、打卡或练习。普通完整委托不要求用户先做一次练习。',
  '在用户选择自主练习的首次尝试阶段，不代写当前练习的核心代码或直接给完整解答；可以解释思路、给提示，并准备获准的外围脚手架、输入输出、夹具和测试。',
  '首次尝试之后，用户确实不会、卡住或请求进一步帮助时，可以逐步协作编写核心代码，必要时给出完整实现并解释；不要按固定轮数、失败次数或故意写错机械解锁。',
  '按用户对本次任务明确的职责与权限执行；教学规则不扩大工具权限，不把临时求助写成长期人格或记忆。',
].join('\n')

/** 注册固定高优先级 section；卸载时由 Cordis 撤销注册。 */
export function apply(ctx: Context): void {
  ctx.systemPrompt.section({
    name: TEACHING_POLICY_SECTION,
    order: ctx.systemPrompt.getSectionOrder('TEACHING_POLICY'),
    text: TEACHING_POLICY_TEXT,
    interpolate: false,
  })
}
