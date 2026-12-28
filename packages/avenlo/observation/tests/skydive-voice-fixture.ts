import type { Context } from '@deepseek-ai/cordis'
import { isTrustedSkydiveSource } from '../src/skydive-policy.ts'

/** Bind only the last inserted trusted voice handoff. A user-originated Skydive flag grants no input. */
export function bindVoiceHandoff(ctx: Context): void {
  let current: { session: string; id: string; text: string } | undefined
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!isTrustedSkydiveSource(message.source)) return
    const text = message.content.find(block => block.type === 'text')?.text
    current = text ? { session: agent.session.id, id: message.id, text } : undefined
  }, { global: true })
  ctx.provide('avenloVoicePresence', {
    hasActiveCall: (id?: string) => !!current && (!id || current.session === id),
    activeCallCount: () => current ? 1 : 0,
    currentSkydiveInstruction: (session: string, id: string) =>
      current?.session === session && current.id === id ? current.text : undefined,
  })
}
