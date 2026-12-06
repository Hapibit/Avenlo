import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** 当前值作用域；会话域使用真实 Session 身份，不用路径代替。 */
export type DomainScope = { readonly kind: 'global' } | { readonly kind: 'session'; readonly id: SessionId }

/** 注册选项；上限按整个域条目的 UTF-8 JSON 字节数计算。 */
export interface DomainOptions {
  readonly scope?: DomainScope
  readonly maxBytes?: number
  /**
   * 是否允许本会话域沿运行时所有权或 subagent 血缘投影给子代理；
   * 仅对 `scope.kind === 'session'` 有效，默认 `false`。
   */
  readonly inheritToSubagents?: boolean
  /**
   * 是否仅向根会话 Agent 投影此全局域，屏蔽所有子代理；
   * 仅对 `scope.kind === 'global'` 有效，默认 `false`。
   */
  readonly rootsOnly?: boolean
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
  /**
   * 将域和作用域绑定到调用方 fiber；重复注册本域返回原句柄。
   * @param domain - 非空域标识，不作为插件名字或权限声明解释。
   * @param options - 作用域及整个域条目的字节上限，默认全局、16 KiB。
   * @returns 只能操作本域的冻结句柄；所有者卸载后句柄失效。
   */
  register(domain: string, options?: DomainOptions): DomainHandle
}
