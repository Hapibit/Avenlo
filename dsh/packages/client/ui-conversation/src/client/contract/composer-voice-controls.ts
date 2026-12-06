/** Voice actions and live call state for the addressed Session's composer. */
export interface ComposerVoiceControls {
  /** Whether the addressed Session has a call that can be ended. */
  isActive(sessionId: string): boolean
  /** Notify after call state changes. The returned callback removes the listener. */
  subscribe(listener: () => void): () => void
  /** End the addressed Session's active call without changing the draft. */
  hangUp(sessionId: string): void | Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    composerVoiceControls: ComposerVoiceControls
  }
}
