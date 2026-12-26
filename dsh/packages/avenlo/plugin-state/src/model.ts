/** 仅由本包注册的 context provider 使用，不是插件读取接口。 */
export const MODEL_CONTEXT: unique symbol = Symbol('plugin state model context')
