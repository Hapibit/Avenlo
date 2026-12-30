/** 本机离线查找端点、模型与向量维度设置的双语词条。 */

/** 本机离线查找设置中文词条。 */
export const memoryLocalEndpointZh = {
  memoryLocalEndpoint: '服务地址',
  memoryLocalEndpointHint: '仅限本机地址（如 Ollama），不支持外部网址。',
  memoryLocalEndpointExample: 'http://127.0.0.1:11434/v1',
  memoryLocalInvalidEndpoint: '请填写本机地址（127.0.0.1、localhost 或 [::1]），不要带账号密码或问号参数。',
  memoryLocalModel: '模型名称',
  memoryLocalDimensions: '高级：匹配长度（通常留空）',
  memoryLocalDimensionsHint: '通常留空即可，会自动匹配模型的默认长度（1–8192）。',
  memoryLocalInvalidDimensions: '长度须为 1 至 8192 之间的正整数。',
  memoryLocalIncomplete: '使用本机离线模型时，需要同时填写服务地址和模型名称。',
} as const

/** 本机离线查找设置英文词条。 */
export const memoryLocalEndpointEn: Record<keyof typeof memoryLocalEndpointZh, string> = {
  memoryLocalEndpoint: 'Service URL',
  memoryLocalEndpointHint: 'Local computer URL only (such as Ollama).',
  memoryLocalEndpointExample: 'http://127.0.0.1:11434/v1',
  memoryLocalInvalidEndpoint: 'Enter a local URL (127.0.0.1, localhost, or [::1]) without credentials or query parameters.',
  memoryLocalModel: 'Model name',
  memoryLocalDimensions: 'Advanced: match length (usually blank)',
  memoryLocalDimensionsHint: 'Leave blank to match the model default automatically (1–8192).',
  memoryLocalInvalidDimensions: 'Match length must be an integer between 1 and 8192.',
  memoryLocalIncomplete: 'Local model search requires both a service URL and a model name.',
}
