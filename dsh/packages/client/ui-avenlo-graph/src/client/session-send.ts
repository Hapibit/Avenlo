/** Shared prompt sender and Composer draft bridge installed at plugin apply time. */
type SessionSender = (sessionId: string, text: string) => Promise<void>
interface DraftOptions { readonly allowSendFallback?: boolean }
type SessionDrafter = (sessionId: string, draft: string, options?: DraftOptions) => Promise<'drafted' | 'sent'>

let sender: SessionSender | undefined
let drafter: SessionDrafter | undefined

/**
 * Install the Session prompt sender once during plugin apply.
 * @param next - Async callback submitting a prompt to `sessionId`.
 */
export function setSessionSender(next: SessionSender | undefined): void { sender = next }

/**
 * Install the Session Composer draft filler once during plugin apply.
 * @param next - Async callback placing a draft into `sessionId`'s Composer or falling back to prompt send.
 */
export function setSessionDrafter(next: SessionDrafter | undefined): void { drafter = next }

/**
 * Send one prompt into the given Session; throws when the bridge is unavailable.
 * @param sessionId - Target Session ID.
 * @param text - Prompt text.
 */
export async function sendToSession(sessionId: string, text: string): Promise<void> {
  if (sender === undefined) throw new Error('graph: session sender unavailable')
  await sender(sessionId, text)
}

/**
 * Populate a follow-up question draft in the owning Session Composer and focus it;
 * falls back to {@link sendToSession} when no Composer input resolver is mounted.
 * @param sessionId - Owning Session ID.
 * @param draft - Follow-up draft text.
 * @param options - Disable immediate submission for drafts that need user input.
 * @returns `'drafted'` when placed into the Composer, `'sent'` when dispatched directly.
 */
export async function draftInSession(sessionId: string, draft: string, options?: DraftOptions): Promise<'drafted' | 'sent'> {
  if (drafter !== undefined) return drafter(sessionId, draft, options)
  if (options?.allowSendFallback === false) throw new Error('graph: session composer unavailable')
  await sendToSession(sessionId, draft)
  return 'sent'
}
