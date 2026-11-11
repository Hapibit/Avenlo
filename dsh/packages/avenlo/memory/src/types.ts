/** 产品记忆的归属、来源与显式批准记录。 */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** 草稿与批准后条目的稳定身份；批准不更换身份。 */
export type MemoryId = Branded<'AvenloMemoryId'>
/** 三类归属不等同于真实性判断。 */
export type MemoryCategory = 'user_fact' | 'ai_background' | 'shared_experience'
/** 表述、实际观察和角色设定明确区分。 */
export interface MemorySource {
  sessionId: SessionId
  seqs: readonly number[]
  detail: string
  nature: 'reported' | 'observed' | 'fictional'
}
/** 写入只能先形成草稿；取代及派生指向已生效条目。 */
export interface MemoryProposal {
  category: MemoryCategory
  text: string
  source: MemorySource
  replaces?: MemoryId
  derivedFrom?: readonly MemoryId[]
}
/** 尚未批准的候选项。 */
export interface MemoryDraft extends MemoryProposal {
  id: MemoryId
  createdAt: string
}
/** 失效状态保留，防止旧条目复活。 */
export interface MemoryRecord extends MemoryDraft {
  factId: MemoryId
  status: 'active' | 'superseded' | 'deleted' | 'invalidated'
  approvedBy: string
  supersededBy?: MemoryId
  invalidatedBy?: MemoryId
}
/** 一个用户回答可处理一批；没有选中的项继续留在草稿。 */
export interface MemoryDecision {
  approve: readonly MemoryId[]
  reject: readonly MemoryId[]
}
/** Host 持有的内容快照；对象身份在本实例内登记。 */
export interface MemoryReview {
  id: string
  drafts: readonly MemoryDraft[]
}
/** 本地批准审计，不代表内容已经被外部事实核验。 */
export interface ApprovalRecord extends MemoryDecision {
  id: string
  at: string
  drafts: readonly MemoryDraft[]
}
/** 调用方准备的短事件，不是整段会话或长期库自动注入。 */
export interface RecentNoteInput {
  text: string
  source: MemorySource
  sharing: 'session' | 'shared'
  memoryIds?: readonly MemoryId[]
}
/** 可有界保留的事件及压缩来源记录。 */
export interface RecentNote extends RecentNoteInput {
  id: string
  at: string
  shadowedSeqs: readonly number[]
}
/** 只写能力；不包含检索、草稿、人设或全平面读取。 */
export interface RecentWriter {
  append(note: RecentNoteInput, signal?: AbortSignal): Promise<RecentNote>
}
/** 完整 context 的条数/字节上限，只能下调产品硬顶。 */
export interface MemoryLimits {
  maxRecentItems?: number
  maxRecentBytes?: number
}
