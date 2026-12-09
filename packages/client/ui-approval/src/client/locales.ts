/** `approval` namespace dictionaries. */

/** Simplified Chinese dictionary and key-set source of truth. */
export const zh = {
  waiting: '等待审批',
  'detail.aria': '审批详情',
  escalation: '工具 {toolName} 请求越权执行',
  reject: '拒绝',
  rejectWithFeedback: '拒绝并说明',
  'rejectFeedback.placeholder': '可选：拒绝时告知 AI 如何调整…',
  'rejectFeedback.aria': '拒绝并附带纠偏说明',
  allowSession: '本会话同类始终允许',
  allowOnce: '允许一次',
} satisfies Record<string, string>

/** Approval dictionary key union. */
export type ApprovalKey = keyof typeof zh

/** English dictionary, checked against the Chinese key set. */
export const en = {
  waiting: 'Waiting for approval',
  'detail.aria': 'Approval details',
  escalation: 'Tool {toolName} requests privileged execution',
  reject: 'Reject',
  rejectWithFeedback: 'Reject with guidance',
  'rejectFeedback.placeholder': 'Optional: tell the assistant how to adjust if rejected...',
  'rejectFeedback.aria': 'Rejection guidance',
  allowSession: 'Always allow similar in session',
  allowOnce: 'Allow once',
} satisfies Record<ApprovalKey, string>
