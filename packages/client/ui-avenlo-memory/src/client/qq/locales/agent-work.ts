import type { QqOwnerAgentMode, QqOwnerAgentTaskState } from '../qq-contract.ts'
import type { QqLocale } from './errors.ts'

/** Typed localized copy seat consumed by `QqAgentWorkSection`. */
export interface QqAgentWorkCopy {
  readonly sectionTitle: string
  readonly sectionSubtitle: string
  readonly modeGroupLabel: string
  readonly modeGroupHint: string
  readonly targetSessionLabel: string
  readonly targetSessionAria: string
  readonly autoSelectSessionOption: string
  readonly taskStatusLabel: string
  readonly cancelTaskButton: string
  readonly cancellingButton: string
  readonly cancelledFeedback: string
  readonly alreadyIdleFeedback: string
  readonly securityNote: string
  modeChoice(mode: QqOwnerAgentMode): string
  taskStateLabel(state: QqOwnerAgentTaskState): string
  taskStatusReadout(state: QqOwnerAgentTaskState): string
  taskSummaryText(summary: string): string
  missingSavedSessionOption(sessionId: string): string
}

/**
 * Create a localized copy dictionary (`zh` or `en`) for `QqAgentWorkSection`.
 * @param locale - Active UI locale.
 * @returns Typed `QqAgentWorkCopy` dictionary.
 */
export function createQqAgentWorkTranslator(locale: QqLocale): QqAgentWorkCopy {
  if (locale === 'en') {
    return {
      sectionTitle: 'Remote Desktop Tasks from QQ',
      sectionSubtitle: 'Let your verified QQ DM dispatch real tasks to your live desktop Agent session and send back the final result.',
      modeGroupLabel: 'Remote task trigger mode',
      modeGroupHint: 'Off keeps QQ strictly as lightweight chat. Command Only requires /do, /work, or /agent. Auto-Detect forwards clear file/code/command requests while keeping casual chat fast.',
      targetSessionLabel: 'Target desktop session',
      targetSessionAria: 'Select target desktop Agent session',
      autoSelectSessionOption: 'Auto-select most recently active desktop session',
      taskStatusLabel: 'Desktop task status',
      cancelTaskButton: 'Cancel Task',
      cancellingButton: 'Cancelling…',
      cancelledFeedback: 'Cancelled the running desktop task.',
      alreadyIdleFeedback: 'No desktop task is currently running.',
      securityNote: 'Only available in verified owner QQ DMs; groups and strangers are isolated. Send /stop or trigger Do Not Disturb anytime to abort.',
      modeChoice: mode => (
        mode === 'off'
          ? 'Off (Chat Only)'
          : mode === 'explicit'
            ? 'Command Only (/do or /work)'
            : 'Auto-Detect Owner Tasks'
      ),
      taskStateLabel: state => (
        state === 'running'
          ? 'Running…'
          : state === 'completed'
            ? 'Completed'
            : state === 'failed'
              ? 'Failed'
              : state === 'cancelled'
                ? 'Cancelled'
                : state === 'timeout'
                  ? 'Timed out'
                  : 'Idle'
      ),
      taskStatusReadout: (state) => {
        const label = state === 'running'
          ? 'Running…'
          : state === 'completed'
            ? 'Completed'
            : state === 'failed'
              ? 'Failed'
              : state === 'cancelled'
                ? 'Cancelled'
                : state === 'timeout'
                  ? 'Timed out'
                  : 'Idle'
        return `Desktop task status: ${label}`
      },
      taskSummaryText: summary => `Latest task: ${summary}`,
      missingSavedSessionOption: sessionId => `Saved session (not open: ${sessionId})`,
    }
  }
  return {
    sectionTitle: '用 QQ 远程指挥电脑干活',
    sectionSubtitle: '开启后，你在 QQ 私聊里发出的工作指令会转交给电脑端桌面会话执行，完成后把最终结论发回 QQ。',
    modeGroupLabel: '远程干活触发方式',
    modeGroupHint: '默认关闭（仅聊天）；「指令触发」仅响应 /do、/work、/干活 等前缀；「自动识别」会分流明确的文件/代码/命令任务，日常闲聊仍走轻聊天。',
    targetSessionLabel: '目标桌面会话',
    targetSessionAria: '选择接收 QQ 任务的目标桌面会话',
    autoSelectSessionOption: '自动选择最近活跃桌面会话',
    taskStatusLabel: '当前任务状态',
    cancelTaskButton: '取消任务',
    cancellingButton: '正在取消…',
    cancelledFeedback: '已取消正在执行的电脑任务。',
    alreadyIdleFeedback: '当前没有正在执行的电脑任务。',
    securityNote: '仅已验证主人 QQ 私聊可用，群聊与陌生人自动隔离，随时可发 /stop 或点紧急静默中止。',
    modeChoice: mode => (
      mode === 'off'
        ? '关闭（仅聊天）'
        : mode === 'explicit'
          ? '指令触发（/do 或 /干活）'
          : '自动识别主人任务'
    ),
    taskStateLabel: state => (
      state === 'running'
        ? '正在执行…'
        : state === 'completed'
          ? '已完成'
          : state === 'failed'
            ? '执行失败'
            : state === 'cancelled'
              ? '已取消'
              : state === 'timeout'
                ? '已超时'
                : '空闲'
    ),
    taskStatusReadout: (state) => {
      const label = state === 'running'
        ? '正在执行…'
        : state === 'completed'
          ? '已完成'
          : state === 'failed'
            ? '执行失败'
            : state === 'cancelled'
              ? '已取消'
              : state === 'timeout'
                ? '已超时'
                : '空闲'
      return `当前任务状态：${label}`
    },
    taskSummaryText: summary => `最近任务：${summary}`,
    missingSavedSessionOption: sessionId => `已保存会话（当前未打开：${sessionId}）`,
  }
}
