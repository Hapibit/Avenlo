---
description: "面向部署方与维护者的 MCP 客户端桥接说明，用于选择、配置或排查连接到外部 MCP 服务器、并将其工具注册到 ctx.tools 的插件。"
kind: "package-reference"
---

# @deepseek-ai/dsh-mcp-client

[English](README.md) | 中文

## 概述

`dsh-mcp-client` 让模型在控制提示词 token 开销的前提下使用外部 MCP（Model Context Protocol）服务器的工具与资源。每台服务器配置一条记录，工具使用如 `mcp__github__create_issue` 的名称。默认配置（`deferLoading: 'auto'`）下，工具数超过 8 个的服务器会把非固定工具延迟加载在本地 BM25 `search_tools`（`mcp__<serverName>__search_tools`）之后，并通过 `compactSchemas: true` 精简 JSON Schema、通过 `McpReadCache` 缓存短 TTL 的 `readOnlyHint: true` 只读调用、通过每世代 `McpResultStore` 与按需延迟注册的 `read_result` 工具承接超过 `maxResultChars` 的大输出。活跃连接会登记到根级 `McpRuntimeRegistry` 供界面检查与诊断。默认不启用任何服务器。随附 profile 已提供[共享资源发现与读取](../mcp-resources/README.zh.md)。服务器指令作为字面文本加入已记录的系统提示词；MCP 提示词模板不受支持。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当模型需要像调用原生工具一样调用外部 MCP 服务器时，添加 `dsh-mcp-client`。为每台服务器指定唯一名称和传输方式。官方 SDK 优先选择可用的 2026-07-28 协议，并回退到支持的旧版协议。本地程序使用 stdio，远端服务使用 Streamable HTTP；stdio 协商会先启动临时探测进程，再启动实际服务进程。

### 最小配置

每台服务器添加一条配置项即可，无需其他内容。harness 启动后，工具数量不超过 `deferLoadingThreshold`（`8`）的服务器会立即暴露全部工具；更大的服务器默认（`deferLoading: 'auto'`）将工具标记为 `deferLoading: true` 并注册一个常驻的 `mcp__<serverName>__search_tools` BM25 搜索工具（`eagerTools` 中列出的原始工具名保持常驻）。

```yaml
- id: mcp-github
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: github
    transport: stdio
    command: npx
    args: ['-y', '@modelcontextprotocol/server-github']
    env:
      GITHUB_TOKEN: !!js process.env.GITHUB_TOKEN

- id: mcp-web
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: web
    transport: streamable-http
    url: http://localhost:3000/mcp
    headers:
      Authorization: !!js '`Bearer ${process.env.MCP_TOKEN}`'
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `transport` | 必填 | `stdio` 或 `streamable-http` |
| `serverName` | 必填 | 服务器工具名称的 namespace；`[A-Za-z0-9_-]{1,32}`，在一个注册作用域内唯一 |
| `command` / `args` / `env` / `cwd` | — | stdio：可执行文件、参数、合并到清洗过的环境之上的额外环境变量、工作目录 |
| `url` / `headers` | — | streamable-http：端点 URL 与额外请求标头 |
| `toolCallTimeoutMs` | `60,000` | 每次 `tools/call` 或资源请求的超时 |
| `maxInstructionBytes` | `32,768` | 包括服务器归属信息在内的服务器指令 UTF-8 字节上限；超出时连接失败 |
| `failOnStartupError` | `false` | 初始连接或工具同步失败时拒绝插件激活 |
| `reconnect.enabled` | `true` | 连接丢失后自动重新连接 |
| `reconnect.initialDelayMs` | `500` | 首次重连延迟；每次连续失败尝试翻倍 |
| `reconnect.maxDelayMs` | `30,000` | 退避上限；同时是重置尝试预算所需的正常运行时长 |
| `reconnect.maxAttempts` | `10` | 每次中断内连续失败尝试次数上限，超出后放弃 |
| `deferLoading` | `'auto'` | `'auto'` 在工具数超过 `deferLoadingThreshold` 时启用延迟加载；`true` 延迟除 `eagerTools` 外的全部工具；`false` 全部立即加载 |
| `deferLoadingThreshold` | `8` | `deferLoading: 'auto'` 触发延迟加载的上游工具数阈值（整数 `>= 1`） |
| `eagerTools` | `[]` | 即使启用延迟加载也保持立即暴露的上游原始工具名列表 |
| `maxResultChars` | `65,536` | 执行确定性头尾截断并溢出存入 `McpResultStore` 前保留的最大模型可见文本字符数 |
| `compactSchemas` | `true` | 通过 `compactToolInputSchema` 剔除非语义 JSON Schema 元数据噪声（`$schema`、`$id`、`$comment`、`examples`、空白 `description`、`deprecated: false` 及冗余属性 `title`） |
| `readCacheTtlMs` | `15,000` | 通过 `McpReadCache` 对 `readOnlyHint: true` 工具进行短 TTL 缓存与在途请求合并的窗口（毫秒）；设为 `0` 禁用 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-mcp-client)是每个受支持字段的穷尽式真源。

启动后，服务器的工具会以 `mcp__<serverName>__<tool>` 形式出现——试着用一条提示词调用其中一个。如果初始连接失败，harness 仍会启动，但该服务器的工具不会出现，并会记录一条错误。设置 `failOnStartupError: true` 会拒绝插件激活；[app-boot 的启动策略](../../boot/app-boot/README.zh.md)仍允许可选 MCP 配置项失败，而不中止 harness。

### 工具命名与共存

模型看到每个工具都带有稳定的服务器限定名称：`mcp__<serverName>__<rawName>`，例如 `mcp__github__create_issue`——与 Claude Code 和 Codex 使用的命名形态相同。只要服务器保持相同的工具名称，名称就保持不变，因此会话历史与权限规则在重启和重载后仍然有效。两个服务器可以同时提供名为 `search` 的工具，分别以 `mcp__github__search` 和 `mcp__web__search` 共存。

- 发布相同工具名称（例如 `search`）的两个服务器会在各自的 namespace 下共存。
- 两条配置项使用相同的服务器名称时，后加载的一条会在加载时以明确错误失败。
- 服务器在工具列表中两次列出同一工具时，其工具列表会被作为无效列表拒绝，上一组工具保持可用。
- SDK 负责发现分页及页数上限。发现失败会保留之前的工具；格式错误的游标链遵循 SDK 的处理行为。
- 工具更新与已有工具名称冲突时，该更新会被整体拒绝——绝不会得到该服务器的部分工具集。

### 调用工具、延迟发现、结果溢出与只读缓存

- **延迟加载与 BM25 `search_tools`（`src/tool-search.ts`）**：启用延迟加载（`deferLoading: true`，或 `'auto'` 且工具数超过 `deferLoadingThreshold`）时，非 `eagerTools` 的上游工具以 `deferLoading: true` 注册，并同步注册由 `McpToolSearchIndex` 驱动的常驻只读工具 `mcp__<serverName>__search_tools`（支持中英文分词、字段加权与精确名加权；若上游已提供 `search_tools` 则跳过）。命中结果返回工具名、描述与紧凑参数摘要，并自动将命中的延迟工具提升为活跃声明以便直接调用。
- **Schema 精简（`src/schema-compact.ts`）**：默认启用（`compactSchemas: true`），`compactToolInputSchema` 剔除非语义元数据（`$schema`、`$id`、`$comment`、`examples`、空白 `description`、`deprecated: false` 与重复属性名的 `title`），同时完整保留 JSON Schema 结构与校验语义。
- **结果截断与 `McpResultStore` + `read_result`（`src/result-store.ts`）**：当单次工具调用合并文本超过 `maxResultChars`（默认 `65,536`）时，桥接器将完整原始文本存入每世代有界 LRU `McpResultStore`（默认 32 条、400 万字符、15 分钟 TTL、SHA-256 内容去重），延迟注册 `mcp__<serverName>__read_result`，并在头尾截断提示中写入 `result_id` 与行数，供模型按字符／行分页或执行防 ReDoS 的大小写不敏感字面量 `query` 搜索。
- **只读缓存（`src/read-cache.ts`）**：`readCacheTtlMs > 0`（默认 `15,000`）时，带 `readOnlyHint: true` 标注的工具共用 `McpReadCache`（规范化 JSON 键、有界 LRU、支持逐调用方 `AbortSignal` 隔离的在途请求合并、读写深拷贝、不缓存 `isError: true`）。同一服务器上的任意非只读调用都会立即清空缓存并推进失效 epoch，防止变更前的在途读取回写过期结果。
- **运行时注册表（`src/registry.ts`）**：每个挂载的 `mcp-client` 实例都会在根级 `McpRuntimeRegistry`（`Symbol.for('dsh.mcp.registry')`）登记实时句柄，向 `ui-plugin-manager` 等管理面提供脱敏配置投影（`redactServerConfig`、`redactUrlCredentials`、`sanitizeMcpError`，绝不外泄环境变量或请求头值）、连接遥测与一键 `reconnect()`。

模型调用 MCP 工具时，调用会以每次调用超时（默认 60 秒）发往远程服务器，并像其他工具调用一样可以取消。结果按块顺序以普通文本返回；资源链接以文本形式显示名称与 URI。如果服务器报告错误，调用会明确失败——模型不会看到虚假的成功。

当前模型接受图片输入且 harness 启用了附件功能时支持图片；图片会像其他图片一样出现在对话中。不支持图片时——以及服务器返回音频或嵌入资源时——模型会看到清晰的诊断消息，而不是什么都没有。

### 启动、工具更新与重连

服务器的工具会在 harness 开始首个轮次之前出现。服务器更改工具列表时，模型的工具集会自动更新；更新失败时，上一组工具继续可用。

服务器连接断开时——例如本地服务器进程崩溃——插件会以从 500 ms 起逐次翻倍、上限 30 s 的延迟自动重连，并刷新工具集；重连进度在日志中可见。中断期间最后已知的工具仍会列出，但对它们的调用会失败，直到服务器恢复。连续失败十次后，该服务器的工具会被移除，重连停止，直到你重载配置或重启 harness；服务器持续连接一段时间后，该计数会重置。设置 `reconnect.enabled: false` 可禁用自动重连——此时工具在断开后仍会列出，但调用失败，直到你重载。编辑配置项会在原地重载服务器连接，未变的名称保持不变。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释桥接背后的设计决策，并指出实现它们的代码位置；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

- **服务器限定身份。** 每个 MCP 工具都有稳定的身份 `(serverName, rawName)`。namespace 是本地配置，绝不采用远程 `serverInfo.name`——远程名称不可信、在部署间不唯一、且升级时可能变化，这些都不允许静默重命名面向模型的工具。
- **命名是固定约定。** 公开名称是 `(serverName, rawName)` 的纯函数，并满足 DeepSeek 函数名称约定；有损规范化会追加 12 位十六进制 SHA-256 hash，使不同身份绝不会折叠。会话历史与权限规则因此能在 HMR（热模块替换）、重新同步和其他服务器变化后保持有效。
- **原始名称是唯一的协议名称。** `tools/call` 始终收到原始名称；公开名称绝不会发给服务器，也绝不会被解析来还原原始名称。
- **要么完整世代，要么没有。** 同步会原子地交换世代：获取失败保留上一世代，注册冲突则回滚整个尝试中的世代。
- **一个规范值，一个投影。** 执行器保留完整的规范 MCP 返回值，并准备有序图文内容。`projectContent` 在 `tools/post-execute` 之前安装已准备的内容，让省略策略看到真实图片块。后续策略的内容替换、值替换和阻止均保持生效。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`Config` schema、`serverName` 预留、注册表登记、激活等待 |
| [`src/connection.ts`](src/connection.ts) | 连接监督器：客户端世代、重连策略、尝试预算、dispose（资源释放） |
| [`src/registry.ts`](src/registry.ts) | 根级 `McpRuntimeRegistry`、密钥脱敏（`redactServerConfig`、`redactUrlCredentials`）与 `sanitizeMcpError` |
| [`src/server-context.ts`](src/server-context.ts) | 资源提供方注册与字面服务器指令 |
| [`src/tools.ts`](src/tools.ts) | 工具桥接：发现、命名、延迟／常驻注册交换、执行、溢出与只读缓存接入、图片投影 |
| [`src/tool-search.ts`](src/tool-search.ts) | 纯本地 BM25 `McpToolSearchIndex`、合成 `search_tools` 定义与确定性头尾截断 |
| [`src/result-store.ts`](src/result-store.ts) | 每世代有界 LRU `McpResultStore` 与延迟注册的 `read_result` 配套工具定义 |
| [`src/schema-compact.ts`](src/schema-compact.ts) | 符合规范的 JSON Schema 精简（`compactToolInputSchema`），剔除非语义元数据噪声 |
| [`src/read-cache.ts`](src/read-cache.ts) | 短 TTL `McpReadCache`，支持在途合并、逐调用方 `AbortSignal` 隔离与 epoch 失效 |
| [`src/transport.ts`](src/transport.ts) | 传输工厂：带清洗环境的 stdio spawn、Streamable HTTP |

导出的 `createMcpToolDefinition(ctx, options)` 将上游工具 schema 和原始结果回调适配到相同的规范值、错误和持久化图像投影。每次回调都收到原样的 `ToolExecution`，包括其 Agent 和取消信号；SDK 的规范类型校验会在投影前检查返回结果。调用方负责注册、取消截止时间和提供方卸载。原生 Cua Driver 提供方使用此适配函数，无需打开 MCP 传输。

### 生命周期与同步

`apply` 解析重连策略、在当前注册作用域内预留 `serverName`、启动监督器，并等待初始连接加发现完成。独立 agent（智能体）作用域可以复用相同 namespace，因为其工具与传输彼此隔离；同一作用域内重复会在加载时失败。监督器把所有同步——初始、通知与重连——串行到同一条队列，因此两次同步绝不会交错执行各自的先 dispose 后注册交换。dispose 会取消待执行的重连、关闭协商中的传输或已绑定的客户端、等待进行中的尝试与排队同步完全停稳，然后注销当前世代。

SDK 通过旧版通知或现代协议订阅接收工具列表变化。监督器将每次重新同步排队；获取失败时保留之前的注册代，注册冲突则回滚本次尝试。每次故障共享一个尝试预算：连续失败达到 `maxAttempts` 后注销工具并停止重连；连接持续超过 `maxDelayMs` 则重置预算。

### 工具执行内部细节

工具调用向 SDK 提供原始名称、完整工具定义、JSON 参数、取消信号及配置的超时。SDK 负责协议校验、已声明输出 schema 的校验和现代协议请求 header。成功结果规范值为 `{ content: JsonValue[], structuredContent? }`，为编程调用方及 PTC 模式保留有效的 MCP JSON 块。MCP `isError` 结果会在图片持久化前抛出。桥接器在保存前校验整批图片；拒绝时将每张图片投影为诊断文本。对未声明 `resources` 能力的服务器，资源列表与模板列表直接返回空页而不调用 SDK，因为 SDK 的兜底逻辑会把诊断写到 stdout，而 ACP 配置档在 stdout 上传输 JSON-RPC。

### 环境清洗（stdio）

子进程环境以子进程 seam 的 `scrubbedParentEnv()` 为基座——删除匹配 `/KEY|PASSWORD|SECRET|TOKEN/i` 的环境名称与所有 `DSH_*` 名称——再在其上合并配置的 `env`，因此显式覆盖得以保留。实际 spawn 由 MCP SDK 负责；本包共享清洗定义，而非 spawn 路径。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从共享工具注册表逐步进入桥接的设计证据与可运行的示例配置。

- [工具子系统参考](../../../docs/subsystems/tools.zh.md)——接收已桥接工具的 `ToolRuntime` 与 `ctx.tools.register()` 约定。
- [规范工具输出约定 reference](../../core/tools/README.zh.md)——MCP 结果如何映射进规范工具输出约定。
- [第三方记忆 MCP 指南](../../../docs/user/guide/mcp-memory.zh.md)——使用本包的三份记忆服务器 overlay。
- [生成配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-mcp-client)——每个受支持配置字段及其源声明。

-----

<a id="model-experience"></a>
## 模型体验

### 已发现的 MCP 工具

#### 模型看到什么

发现成功后，SDK 接受的 MCP 工具以确定性名称 `mcp__<serverName>__<rawName>` 注册（`compactSchemas: true` 时自动精简输入 schema）。未激活延迟加载时（`deferLoading: false`，或 `'auto'` 且工具数不超过 `deferLoadingThreshold`），所有工具直接出现在模型的工具列表中；激活延迟加载时，初始仅暴露 `eagerTools` 与合成的 `mcp__<serverName>__search_tools`，延迟工具在被 `search_tools` 命中并提升后才进入活跃工具声明。任一调用的文本超过 `maxResultChars` 时，模型看到带 `result_id` 的头尾截断结果及按需延迟注册的 `mcp__<serverName>__read_result`。重新同步会替换注册代并清理对应世代的溢出存储与缓存；释放或重连预算耗尽会移除工具。

#### Token 影响

延迟加载避免在大型 MCP 服务器启动时一次性支付全量输入 schema token（仅 `eagerTools` 与 `search_tools` 进入初始请求，直到按需提升具体工具），`compactSchemas` 剔除已注册 schema 中的非语义元数据，`maxResultChars` 约束超大输出并允许通过 `read_result` 按需分页读取。已配置客户端还会启用[共享资源工具与服务器名称提示词](../mcp-resources/README.zh.md#model-experience)。

#### KV Cache 影响

已发现工具集合及其 schema 不变时，工具定义前缀保持稳定。增加、移除、重命名或更改工具的重新同步会替换定义，并可能使从第一个变化的 schema token 起的复用失效；恢复未变列表的重连会生成完全相同的定义，前缀保持稳定。

### 工具调用历史与结果

#### 模型看到什么

公开工具名称和 JSON 参数保留在 assistant 历史中。规范值始终为程序化调用方与 PTC 模式调用方保留完整的 MCP JSON 块与可选结构化内容；受支持的图片块在确切路由能力得到证明后，按原始顺序与文本一起投影。被拒绝的图片、音频、嵌入资源、资源链接与未知块继续以有界文本诊断可见；MCP `isError` 会在图片持久化之前拒绝调用。

#### Token 影响

参数、映射后的文本与持久图片引用保留到压缩（compaction）发生时。内联 MCP base64 只存在于执行局部的规范值中，绝不会复制进会话事件；提供方会从附件存储读取经过校验的字节。音频与嵌入资源载荷不会进入模型上下文。

#### KV Cache 影响

仅追加；新可见内容位于可复用请求前缀之后，不会使现有 KV-cache 条目失效。

### 服务器指令

#### 模型看到什么

每个成功连接返回的非空白指令保存在一个带服务器名称的段落中。未返回指令或指令仅含空白时，不向提示词添加文本。花括号保持字面值。替代连接仅在发现成功后发布其指令；释放或耗尽恢复预算时移除该段落。

#### Token 影响

作用域段落生效期间，服务器指令为模型请求贡献文本。资源文档仅通过显式资源读取进入历史。

#### KV Cache 影响

未变化的指令保留相同提示词文本。更新或移除指令会改变下一次组装的系统消息及其可复用前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明你无法用本插件做什么、以及何时需要运维注意。它们是当前包约束，不是与其他 MCP 客户端的对比，也不是任务积压。

- **资源按需读取**——随附 profile 提供[共享资源服务](../mcp-resources/README.zh.md)；资源订阅与 MCP 提示词模板不受支持。
- **启动与发现超时继承自 MCP SDK**——插件不暴露单独的连接或发现超时。协商与发现使用 SDK 默认的 60 秒请求超时；发现也使用 SDK 的页数上限。插件卸载先关闭传输以中断待处理的启动请求，再等待清理。
- **重连处理协商失败与传输关闭**——初始探测失败或 stdio 子进程崩溃都会使用配置的重连预算。HTTP 建立连接后，请求失败使用 SDK 传输的恢复机制，而非重新创建连接。
- **图片是唯一的持久丰富结果桥接**——PNG、JPEG、WebP 与 GIF 在确切能力得到证明后进入 Native 上下文。音频与嵌入资源载荷仍只存在于执行局部并带明确诊断，资源链接只以文本保留名称与 URI。
- **无效的协议结果或输出 schema 由 SDK 拒绝**——桥接器不接受旧式 `toolResult` 替代结果，也不绕过已声明的 schema 校验。
- **要求基于任务的 MCP 工具在调用时被拒绝**——要求使用基于任务的执行（task-based execution）扩展的工具会抛出异常而非被桥接；该扩展未实现。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本开发备注是维护者的工作上下文：开放设计问题与尚未决定的探索方向。它明确不具权威性——已交付行为、限制与既定理由以上文、包代码与所链接的 Agent Note 为准。

- 公开名称算法是由测试固定的 v1 约定；发布后更改会破坏会话历史与权限规则。
- 由 DSH 显式拥有的连接与发现超时是开放的探索方向；SDK 的 60 秒默认值约束着启动请求。
- Streamable HTTP 的重连归属仍未决定：按请求重试是 SDK 行为，supervisor 也可以拥有 HTTP 世代。
- MCP 提示词模板需要独立的用户选择和模板调用机制。
- 固定的 MCP SDK 仍在演化；上游破坏性变更需要更新桥接。

</details>
