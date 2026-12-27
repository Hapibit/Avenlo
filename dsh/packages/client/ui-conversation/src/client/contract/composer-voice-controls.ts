/** Voice actions and live call state for the addressed Session's composer. */
export interface ComposerVoiceControls {
  /**
   * Check whether the addressed Session has an active call that can be ended.
   * @param sessionId - Target Session identifier.
   * @returns `true` when the Session has an active call that can be hung up.
   */
  isActive(sessionId: string): boolean
  /**
   * Check whether the addressed Session currently shows a conversation-owned voice error.
   * @param sessionId - Target Session identifier.
   * @returns `true` when the Session's inline voice control has a visible error popover.
   */
  hasError?(sessionId: string): boolean
  /**
   * Subscribe to call state changes across Sessions.
   * @param listener - Callback invoked after call state changes.
   * @returns Unsubscribe callback that removes the listener.
   */
  subscribe(listener: () => void): () => void
  /**
   * End the addressed Session's active call without changing the draft.
   * @param sessionId - Target Session identifier.
   * @returns Completion signal once the hang-up request settles.
   */
  hangUp(sessionId: string): void | Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    composerVoiceControls: ComposerVoiceControls
  }
}
