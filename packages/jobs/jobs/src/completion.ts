/** Canonical bounded background completion notices. @module */
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, UserMessage } from '@deepseek-ai/dsh-llm'
import { TextRetainer } from '@deepseek-ai/dsh-output-retention'
import type { JobView } from './types.ts'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'tool-jobs': { kind: 'tool-jobs' } & ContextFormed }
}
const encoder = new TextEncoder()
function retainHead(text: string, maxBytes: number): string {
  const retainer = new TextRetainer({ kind: 'head', maxBytes })
  retainer.push(text)
  return retainer.finish().text
}
function completionStatus(job: JobView): string {
  const detail = job.progress ?? job.detail
  return detail === undefined ? `[status: ${job.status}]` : `[status: ${job.status}, ${detail}]`
}
/**
 * One-line account of a settled job for the `notice` form's collapsed row.
 * @param job - the settled job.
 * @returns its kind, label, and status, bounded like every notice summary.
 */
function completionSummary(job: JobView): string {
  return boundContextSummary(`${job.kind} ${job.label} ${completionStatus(job)}`)
}

function fitCompletionNotice(job: JobView): string {
  const prefix = `background job ${job.id}`
  const detail = ` (${job.kind}: ${job.label}) finished ${completionStatus(job)}`
  const action = '\nDone; job_output.'
  const complete = `${prefix}${detail}. Read its output with job_output.`
  const maxBytes = job.outputLimitBytes
  if (maxBytes === undefined || encoder.encode(complete).byteLength <= maxBytes) return complete
  const omitted = '\n[notice truncated]'
  const fixed = `${prefix}${omitted}${action}`
  const fixedBytes = encoder.encode(fixed).byteLength
  if (fixedBytes <= maxBytes) {
    return fixedBytes === maxBytes
      ? fixed
      : `${prefix}${retainHead(detail, maxBytes - fixedBytes)}${omitted}${action}`
  }
  const compact = `${prefix}${action}`
  const compactBytes = encoder.encode(compact).byteLength
  if (compactBytes <= maxBytes) return compact
  // A partial UUID cannot identify the job. Point the model at the listing instead.
  const recovery = 'background job ended; use job_list for id.'
  if (encoder.encode(recovery).byteLength <= maxBytes) return recovery
  return retainHead('job_list', maxBytes)
}

/**
 * Build the registry's bounded completion notice.
 * @param job - committed projection.
 * @returns canonical notice.
 */
export function createJobCompletionMessage(job: JobView): UserMessage {
  const message = createUserMessage({ content: [{ type: 'text', text: fitCompletionNotice(job) }],
    source: { kind: 'tool-jobs', form: 'notice', summary: completionSummary(job) } })
  for (const block of message.content) Object.freeze(block)
  Object.freeze(message.content)
  Object.freeze(message.source)
  return Object.freeze(message)
}
