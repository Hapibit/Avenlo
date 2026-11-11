import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** 当前值作用域；会话域使用真实 Session 身份，不用路径代替。 */
export type DomainScope = { readonly kind: 'global' } | { readonly kind: 'session'; readonly id: SessionId }

/** 注册选项；上限按整个域条目的 UTF-8 JSON 字节数计算。 */
export interface DomainOptions {
  readonly scope?: DomainScope
  readonly maxBytes?: number
}

/** 只持有一个域的能力；不接收域名参数，也不提供全平面读取。 */
export interface DomainHandle {
  /** 原子替换当前值；不合法或超限时拒绝并保留旧值。 */
  write(value: JsonValue): void
  /** 返回脱离输入对象且深冻结的本域当前值。 */
  read(): JsonValue | undefined
  /** 撤销当前值，保留注册所有权，直到所属 fiber 卸载。 */
  clear(): void
}

/** 插件公开服务只允许申请本 fiber 的域句柄。 */
export interface PluginStateApi {
  register(domain: string, options?: DomainOptions): DomainHandle
}
