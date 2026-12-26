/**
 * 后台静默生成失败错误叶模块：
 * 保持零内部依赖，避免 `generation.ts` 与 `generation-silent-helpers.ts` 之间产生运行时循环导入。
 */

/** 结构化后端静默生成失败错误，携带可读消息与机器判别错误码。 */
export class CompanionGenerationFailure extends /* plain-error: Leaf coded error for silent generation failures. */ Error {
  /** 可选机器判别错误码。 */
  readonly code?: string
  constructor(message: string, code?: string) {
    super(message)
    this.name = 'CompanionGenerationFailure'
    if (code !== undefined) this.code = code
  }
}
