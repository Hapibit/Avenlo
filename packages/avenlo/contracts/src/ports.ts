/**
 * Avenlo 跨包共享服务端口契约与结构化类型守卫。
 * 收口 `AvenloCoreDbPort`、`SharedLocalEmbeddingPort` 与 `AuxiliaryBudgetWindowState`，避免跨包镜像定义。
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { isPlainRecord } from './guards.ts'

/** 跨领域变更事件广播支持的领域名。 */
export type AvenloCoreDomain = 'memory' | 'companion' | 'pet' | 'commitments' | (string & {})

/** 跨领域变更通知事件载荷。 */
export interface AvenloCoreDomainEvent {
  readonly domain: AvenloCoreDomain
  readonly detail?: Record<string, unknown>
}

/** 跨领域变更监听回调类型。 */
export type AvenloCoreDomainListener = (event: AvenloCoreDomainEvent) => void

/** 仅包含只读查询能力的 `avenloCoreDb` 最小端口接口。 */
export interface AvenloCoreDbReadOnlyPort {
  withRead<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T, fallback: T): T
}

/** 与 `avenlo-core.sqlite` 核心服务精确对齐的共享数据库端口接口。 */
export interface AvenloCoreDbPort extends AvenloCoreDbReadOnlyPort {
  readonly dbPath: string
  withImmediateTx<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T): T
  getSqliteDataVersion(): number
  notifyDomainChanged(domain: AvenloCoreDomain, detail?: Record<string, unknown>): void
  subscribeDomainChanged(listener: AvenloCoreDomainListener): () => void
  close(): void
}

/** 共享本地向量嵌入推理结果。 */
export interface SharedLocalEmbeddingResult {
  readonly vectors: number[][] | null
  readonly reason: string | null
}

/** 跨包复用的本地向量嵌入服务最小端口（如 `ctx.avenloLocalEmbedding`）。 */
export interface SharedLocalEmbeddingPort {
  readonly fingerprint: string
  isAvailable(): boolean
  embedTexts(texts: readonly string[], signal?: AbortSignal): Promise<SharedLocalEmbeddingResult>
}

/** 单个共享 `am_budget` 辅助模型日度预算窗口状态快照。 */
export interface AuxiliaryBudgetWindowState {
  readonly granted: number
  readonly used: number
}

/**
 * 判断未知值是否满足 {@link AvenloCoreDbReadOnlyPort} 只读查询接口。
 * @param value - 待检测的未知服务实例。
 * @returns 具备 `withRead` 方法时返回 `true`。
 */
export function isAvenloCoreDbReadOnlyPort(value: unknown): value is AvenloCoreDbReadOnlyPort {
  return isPlainRecord(value) && typeof value['withRead'] === 'function'
}

/**
 * 判断未知值是否满足 {@link AvenloCoreDbPort} 全部必需属性与方法。
 * @param value - 待检测的未知服务实例。
 * @returns 完整实现共享数据库端口时返回 `true`。
 */
export function isAvenloCoreDbPort(value: unknown): value is AvenloCoreDbPort {
  return isPlainRecord(value)
    && typeof value['dbPath'] === 'string'
    && typeof value['withImmediateTx'] === 'function'
    && typeof value['getSqliteDataVersion'] === 'function'
    && typeof value['notifyDomainChanged'] === 'function'
    && typeof value['subscribeDomainChanged'] === 'function'
    && typeof value['close'] === 'function'
    && isAvenloCoreDbReadOnlyPort(value)
}
