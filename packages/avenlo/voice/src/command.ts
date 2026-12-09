import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'

/** `/live` 命令在输入框菜单中的本地化说明。 */
export const LIVE_COMMAND_DESCRIPTION = '实时语音 · 在当前会话中开启或查看实时语音'

/**
 * 执行 `/live` 斜杠命令，输出实时语音的快捷键和行为说明。
 * @param invocation - 用户触发的命令调用上下文。
 * @returns 命令执行结果文本。
 */
export function executeLiveCommand(invocation: CommandInvocation): CommandResult {
  const raw = invocation.rawInput.trim().toLowerCase()
  if (raw === 'help' || raw === '帮助') {
    return {
      kind: 'success',
      text: [
        'Avenlo Voice 可在当前对话中直接开启实时语音通话。',
        '按 Ctrl+Shift+L（Mac 为 Cmd+Shift+L）或点击输入框右侧语音按钮即可开始通话。',
        '通话中可通过独立静音按钮开关麦克风，按 Esc、点击挂断按钮或再次按 Ctrl+Shift+L（Cmd+Shift+L）结束通话。',
        '实际任务仍由当前对话中的助手完成，语音入口仅负责实时对话与播报。',
      ].join('\n'),
    }
  }
  return {
    kind: 'success',
    text: '点击输入框右侧语音按钮，或按 Ctrl+Shift+L（Mac 为 Cmd+Shift+L）即可在当前对话中开启实时语音。',
  }
}
