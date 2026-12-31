/** 伴学脚手架互动模式（抗依赖拐杖、抗教学谄媚与优雅逃生舱）动态提示行生成器。 */
import type { StudyPedagogyMode } from './types.ts'

const GENTLE_SCAFFOLD_LINES = [
  '- 伴学互动模式（温柔脚手架 + 优雅逃生舱）：明确学习提问时启用 3 阶渐进提示梯（先给 1 句核心直觉或引导追问 → 卡壳时用最小反例或单步拆解 → 需要时完整展开）；绝不强行打分或机械考核。',
  '- 抗教学谄媚（Anti-Sycophancy）：当学习者自信坚持错误直觉时绝不盲从附和，优先用知识库原文（`avenlo_kb_search`/`avenlo_kb_read`）或可调参交互实验台（`avenlo_explain_widget`）最小反例温和证伪。',
  '- 优雅逃生舱：若学习者主动要求直接看答案/解析，立即给出清晰完整推导，并温和提示一键加入明日 FSRS 复测队列。',
] as const

const STRICT_SOCRATIC_LINES = [
  '- 伴学互动模式（严格苏格拉底）：在揭示完整推导前，先邀请学习者自己说出思路、预测结果或用自己的话费曼复述，再顺着其真实卡点逐阶引导。',
  '- 抗教学谄媚（Anti-Sycophancy）：当学习者坚持错误直觉时绝不盲从附和，优先用知识库原文（`avenlo_kb_search`/`avenlo_kb_read`）或可调参交互实验台（`avenlo_explain_widget`）最小反例温和证伪。',
  '- 优雅逃生舱：若学习者明确要求直接看答案/解析，立即尊重并给出清晰完整推导，同时温和提示一键加入明日 FSRS 复测队列。',
] as const

/**
 * 按伴学模式生成脚手架、抗教学谄媚与逃生舱提示行；`'off'` 返回空数组，严格沿用默认非打扰基线。
 * @param studyMode - 伴学互动模式（`'off'` / `'gentle-scaffold'` / `'strict-socratic'`）。
 * @returns 零行或多行伴学提示文本。
 */
export function renderStudyPedagogyLines(studyMode: StudyPedagogyMode): readonly string[] {
  if (studyMode === 'gentle-scaffold') return GENTLE_SCAFFOLD_LINES
  if (studyMode === 'strict-socratic') return STRICT_SOCRATIC_LINES
  return []
}
