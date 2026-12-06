/** Sequence message parsing for the graph's timing nodes; pure and DOM-free. */

export interface SequenceMessage {
  from: string
  to: string
  label: string
  /** `A --> B: label` draws a dashed return arrow. */
  dashed: boolean
}

/**
 * Parse one message per line; accepts `A -> B: label` and `A --> B: label` (spaces optional).
 * @param lines Source lines to parse or search.
 * @returns The parsed sequence messages in source order.
 */
export function parseMessages(lines: readonly string[]): SequenceMessage[] {
  const messages: SequenceMessage[] = []
  for (const line of lines) {
    // `indexOf('->')` also finds the tail of `-->`; the hyphen right before it
    // makes the token dashed and moves the sender boundary one character left.
    const solid = line.indexOf('->')
    if (solid === -1) continue
    const dashed = line[solid - 1] === '-'
    const from = line.slice(0, dashed ? solid - 1 : solid).trim()
    const rest = line.slice(solid + 2)
    // The first colon after the arrow starts the label; the label itself may
    // contain colons. A missing colon means an empty label.
    const colon = rest.indexOf(':')
    const to = (colon === -1 ? rest : rest.slice(0, colon)).trim()
    if (from === '' || to === '') continue
    messages.push({
      from,
      to,
      label: colon === -1 ? '' : rest.slice(colon + 1).trim(),
      dashed,
    })
  }
  return messages
}

/**
 * Trim, drop blank lines and duplicates (order preserved).
 * @param names Names of the candidates to resolve.
 * @returns The distinct sequence participants in display order.
 */
export function normalizeParticipants(names: readonly string[]): string[] {
  const seen = new Set<string>()
  const participants: string[] = []
  for (const name of names) {
    const trimmed = name.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    participants.push(trimmed)
  }
  return participants
}

/**
 * Lifeline width in canvas pixels: 160 per participant, minimum 420.
 * @param participants Sequence participants in display order.
 * @returns The diagram width needed for the participants.
 */
export function sequenceWidth(participants: readonly string[]): number {
  return Math.max(420, participants.length * 160)
}

/**
 * Canvas height for a message list: 96 header + 48 per message, minimum 200.
 * @param messageCount Number of sequence messages to accommodate.
 * @returns The diagram height needed for the messages.
 */
export function sequenceHeight(messageCount: number): number {
  return Math.max(200, 96 + messageCount * 48)
}

/** One contiguous execution bar on a lifeline, measured in message rows. */
export interface ActivationRun {
  start: number
  end: number
}

/**
 * Derive UML activation bars from message order: a call opens a bar on its
 * receiver, a reply closes the sender's newest open bar, and nested calls
 * merge into the outermost bar. Self messages open a one-row bar only when
 * the participant has none, and a call that is never answered runs to the
 * last row.
 * @param rows Ordered records used to compose the result.
 * @returns Activation intervals grouped by sequence participant.
 */
export function computeActivations(
  rows: readonly SequenceMessage[],
): Map<string, ActivationRun[]> {
  const runs = new Map<string, ActivationRun[]>()
  const open = new Map<string, number[]>()
  const add = (name: string, start: number, end: number): void => {
    const list = runs.get(name) ?? []
    list.push({ start, end })
    runs.set(name, list)
  }
  rows.forEach((row, index) => {
    if (row.from === row.to) {
      if ((open.get(row.from)?.length ?? 0) === 0) add(row.from, index, index)
      return
    }
    if (row.dashed) {
      const stack = open.get(row.from)
      if (stack === undefined) return
      const start = stack.pop()
      if (start !== undefined && stack.length === 0) add(row.from, start, index)
      return
    }
    const stack = open.get(row.to) ?? []
    stack.push(index)
    open.set(row.to, stack)
  })
  for (const [name, stack] of open) {
    const start = stack[0]
    if (start !== undefined) add(name, start, Math.max(rows.length - 1, start))
  }
  return runs
}
