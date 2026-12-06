import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'

/**
 * 执行 `/live` 斜杠命令，输出实时语音的快捷键和行为说明。
 * @param invocation - 用户触发的命令调用上下文。
 * @returns 命令执行结果文本。
 */
export function executeLiveCommand(invocation: CommandInvocation): CommandResult {
  const raw = invocation.rawInput.trim().toLowerCase()
  if (raw === 'help') {
    return {
      kind: 'success',
      text: [
        'Avenlo Voice connects realtime Aliyun voice calls directly to this session.',
        'Press Ctrl+Shift+L (Cmd+Shift+L on Mac) or click Voice in the composer to start a realtime call.',
        'Space mutes while the live bar is focused. Esc or Ctrl+Shift+L (Cmd+Shift+L) again ends the call.',
        'Coding work is delegated to this DSH session; the voice surface only speaks.',
      ].join('\n'),
    }
  }
  return {
    kind: 'success',
    text: 'Open Voice from the composer (Ctrl+Shift+L / Cmd+Shift+L). The voice call stays in this session.',
  }
}
