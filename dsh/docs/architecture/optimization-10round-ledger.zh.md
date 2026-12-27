# Avenlo 十轮优化台账

[English](optimization-10round-ledger.md) | 中文

本台账追踪 Phase B 十轮性能与架构优化行动，从 `release/dsh-0.4-avenlo` 基线锚点推进至最终目标 `release/dsh-0.4-avenlo-opt10`。每一轮均记录由 `scripts/bench-avenlo-opt.ts` 产出的同口径基准数据，关联在[Avenlo 基础改造台账](avenlo-base-modifications.zh.md)中登记的上游共享文件修改，并在推进前强制要求可复现的实证结果。

## 度量方法

每一轮优化均在完全相同的本地硬件（`win32`、`x64`）与钉死的 Node.js 运行时（`v24.24.0`）上遵循 `Explain the Number` 契约。预热轮次在正式计时样本之前执行，避免 JIT 编译与操作系统文件系统预热扭曲测量窗口。每项指标通过 `pnpm exec tsx scripts/bench-avenlo-opt.ts --round=<N> --phase=before|after [--compare=<before-json>]` 以机器可读 JSON 输出样本数、`median`、`p95`、`mean`、`min` 与 `max`。

任何改动若在同口径样本条件下未能证明可复现收益、引入功能或延迟回退，或在缺乏可度量收益的情况下增加阅读负担，均在本轮收口前自动回退。

## 十轮总览

| 轮次 | 目标范围 | 状态 | 基线锚点 | 优化前摘要 | 优化后摘要 | 加速比 / 变化 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Opt R1 | 冷启动、CLI 懒启动与 `app-boot` 预检/元数据/解析热路径 | 已完成（`opt/r1-green`，6–0 PASS，均分 9.80/10） | `release/dsh-0.4-avenlo` | CLI 128.07 ms；预检 31.48 ms；元数据 40.77 ms；解析器 74.20 ms | CLI 75.87 ms；预检 2.74 ms；`PluginPackages.metaOf` 0.76 ms；解析器（热态复装）2.36 ms | CLI **1.69x**、预检 **11.48x**、`PluginPackages.metaOf` **53.71x**、复装解析器 **31.43x** |
| Opt R2 | LLM 请求热路径、序列化、SSE 快路径与 KV-Cache 零开销 | 已完成（`opt/r2-green`，6–0 PASS，均分 9.72/10） | `opt/r1-green` | 估算 1.737 ms；SSE 8.109 ms；预压缩 4.136 ms；header 15.600 ms；系统提示 5.689 ms；pi 前缀 5.577 ms | 估算 0.408 ms；SSE 2.102 ms；预压缩 0.256 ms；header 1.069 ms；系统提示 0.764 ms；pi 前缀 2.263 ms | 估算 **4.26x**、SSE **3.86x**、预压缩 **16.16x**、header **14.59x**、系统提示 **7.45x**、pi 前缀 **2.46x** |
| Opt R3 | 长上下文压缩、CJK 计价、AgentFold 与 5 级微压缩算法跃迁 | 已完成（`opt/r3-green`，6–0 PASS，均分 9.85/10） | `opt/r2-green` | 折叠 0.721 ms；锚点 12.069 ms；重叠读 13.092 ms；分离读 11.071 ms；落盘 41.641 ms | 折叠 0.579 ms；锚点 7.409 ms；重叠读 5.414 ms；分离读 2.696 ms；落盘 32.616 ms | 折叠 **1.25x**、锚点 **1.63x**（+Tier-1 11/11）、重叠 **2.42x** / 分离 **4.11x** 天际线、异步落盘 **1.28x** |
| Opt R4 | 记忆 SOTA 质量（双时间/准入/空闲调度/冷热分层）、SQLite 与 100 MB 流式知识库 | 已完成（`opt/r4-green`，6–0 PASS，均分 9.65/10） | `opt/r3-green` | 召回 39.391 ms；写入 136.854 ms；同步 47.633 ms；墓碑 43.335 ms；16 MiB 切片 42.677 ms | 召回 32.633 ms；写入 105.192 ms；同步 28.615 ms；墓碑 2.426 ms；16 MiB 切片 1.659 ms | 召回 **1.21x**、写入 **1.30x**、同步 **1.66x**、墓碑 **17.86x**、16 MiB 切片 **25.72x** |
| Opt R5 | Electron 桌面端（`productName: 'Avenlo'`）、桌宠动画/IPC、Skydive 视觉/UIA 与语音低延迟 | 已完成（`opt/r5-green`，6–0 PASS，均分 9.67/10） | `opt/r4-green` | 静态服务 229.579 ms；声云 36.513 ms；桌宠 26.049 ms；视觉 75.576 ms；语音 294.784 ms | 静态服务 34.267 ms；声云 21.398 ms；桌宠 3.989 ms；视觉 24.189 ms；语音 53.854 ms | 静态服务 **6.70x**、声云 **1.71x**、桌宠 **6.53x**、视觉 **3.12x**、语音 **5.47x** |
| Opt R6 | 工具展示 UI 全面重塑（6 路 UI 资源调研与现成 MIT 组件复用 + `ui-critic` 盲审）、React 19 渲染性能、`@xyflow/react` 图谱与前端瘦身 | 已完成（`opt/r6-green`，6–0 PASS，均分 9.58/10） | `opt/r5-green` | KaTeX 704.3 KB；入口 gz 786.2 KB（原始 4.50 MB）；图谱 0.864 ms；台账 157.891 ms；待办 INP 1,011.974 ms | KaTeX 353.7 KB；入口 gz 431.5 KB（原始 2.76 MB）；图谱 0.580 ms；台账 53.758 ms；待办 INP 13.109 ms | KaTeX **1.99x**、入口 gzip **1.82x**（原始 **1.63x**）、图谱高亮 **1.49x**、台账 **2.94x**、待办 INP **77.20x**（+50/50 工具卡与语音 400 根因修复） |
| Opt R7 | 工具执行层、大仓检索编辑、MCP LRU 与 QQ 并发吞吐 | 已完成（`opt/r7-green`，6–0 PASS，均分 9.97/10） | `opt/r6-green` | 目录枚举 55.407 ms；检索 16.189 ms；MCP 同步 74.484 ms；QQ OneBot 4.283 ms；QQ 队列/语音 22.245 ms | 目录枚举 4.429 ms；检索 2.178 ms；MCP 同步 11.143 ms；QQ OneBot 1.944 ms；QQ 队列/语音 2.819 ms | 目录枚举 **12.51x**、检索 **7.43x**、MCP 同步 **6.68x**、QQ OneBot **2.20x**、QQ 队列/语音 **7.89x** |
| Opt R8 | Poteto 深度代码园艺 `gardener` 大扫除（死代码、`Comment Sicko`、30s 阅读负担） | 已完成（`opt/r8-green`，6–0 PASS，均分 9.77/10） | `opt/r7-green` | 93,353 棘轮行（73 文件）；最大 2,544 行；61 静默 catch；14 园艺目标 | 70,964 棘轮行（62 文件）；最大 1,748 行；44 静默 catch；1 目标（0 死代码） | 棘轮行 **1.32x**（-23.98%）、文件数 **1.18x**、最大文件 **1.46x**、静默 catch **1.39x**、死代码目标 **14.00x** |
| Opt R9 | 类型安全、边界契约与 7 层结构化 AST/Lint/属性测试门禁 | 已完成（`opt/r9-green`，6–0 PASS，均分 9.78/10） | `opt/r8-green` | 44 静默 catch（28 文件）；4 测试 `as unknown as`；8 未固化错题门禁；9 边界/布尔袋隐患 | 0 静默 catch（0 文件）；0 测试 `as unknown as`；0 未固化门禁（8/8 锁死）；0 边界隐患 | **全 5 项 -100%**（+8 项永久 AST/产物门禁与 `backend-macos` 真 Bug 根治） |
| Opt R10 | 全栈极限长稳压测、Windows 打包终审与 `release/dsh-0.4-avenlo-opt10` 签发 | 待最终 6 评委终审签发（>= 9.7/10） | `release/dsh-0.4-avenlo` | R6 前入口 gz 786,249 B（原始 4,503,474 B）；R10 长稳与打包基线 | 1 万条记忆 725.371 ms；100 MiB 切片 4.757 ms；2k 压缩 2.417 ms；堆增量 +9.44 MiB（rss 728.11 MiB）；入口 gz 437,350 B（原始 2,782,221 B）；Win 安装包 457.71 MiB | 入口 gzip **1.80x**（原始 **1.62x**）、`katex-runtime` 314 B、`invalidChunks = 0`、0 复活、Win 冒烟退出码 0（待最终签发） |

## Opt Round 1 基线与结果

Opt Round 1 基线数据在 `win32`（`x64`）与 Node `v24.24.0` 环境下基于 `release/dsh-0.4-avenlo` 基线锚点采集。按实证回滚策略撤回 V8 编译缓存实验后，Opt Round 1 对[Avenlo 基础改造台账](avenlo-base-modifications.zh.md)治理范围内的上游共享文件零修改。

**瓶颈根因归因（`Explain the Number`）与已回滚实验**：
- **已回滚 —— V8 `enableCompileCache()`（`Explain the Number` + 安全红线）**：在 Windows NTFS 上实测显示，`enableCompileCache()` 使 `--dump-default-config` 热态中位数反慢 `+2.68 ms`（`+1.32%`），且在 137–403 个模块冷写时引入 `+97 至 +365 ms` 罚时并伴随共享临时目录隔离风险；已干净回滚 `apps/cli`、`apps/desktop` 与 `apps/desktop-host` 全部编译缓存改动。
- `r1.cli_version_cold_ms`（**1.69x**，`-40.76%`）：原 `apps/cli/src/bin.ts` 为读取版本号在顶层急切导入 `@deepseek-ai/dsh-app-boot`（拖入 `ajv`/`yaml`/`semver`/`cordis` 等 139 个模块）。改为直接读取 `apps/cli/package.json`（并在 `lib/types/bin.js` 下按 `ENOENT` 回退至 `../../package.json`），将 `@deepseek-ai/dsh-app-boot` 延迟到实际 `profile`/`plugin`/`dump` 分支后省去约 52 ms 冷启动解析耗时。
- `r1.app_boot_preflight_120rows_ms`（**11.48x**，`-91.29%`）：`compatibility-preflight.ts` 的单次调用 `PreflightMemo` 消除共享包条目间的重复 `realpathSync`、祖先 `package.json` 遍历、`JSON.parse(readFileSync)`、`getDshRuntimeVersion()` 与 `evaluatePluginCompatibility`，并以非内置哨兵名杜绝搜索路径缓存投毒，同时继续对与内置模块同名的 npm 子路径执行完整准入校验。
- `r1.app_boot_read_plugin_meta_40x_ms`（**53.71x**，`-98.14%`）：直调 `readPluginMeta()` 保持 100% 无状态实时直读（`40.459 ms` 对照基准），根除 NTFS mtime 粒度与符号链接重定向风险；在 `PluginPackages.metaOf()` 实施随 `replace()`/`dispose()` 原子清空、排除 `linkedRoots` 与错误项的 512 容量防御性克隆世代缓存，将 40 次重复查询降至 `0.759 ms`。
- `r1.app_boot_resolver_compile_lookup_ms`（热态隔离内复装 **31.43x**，`-96.82%`）：将 `internalModules()` 收敛为隔离级惰性单例，消除重载、多 profile 宿主与测试套件中每次安装约 68 ms 的 `node-addon-require-builtin` 重复查找（进程首次冷安装仍为约 `71.6 ms`，`~1.04x`），配合 `compileResolution` 规范路径去重与 2048 有界 profile 作用域缓存。

| 指标 | 样本数 | 优化前中位数 | 优化前 p95 | 优化后中位数 | 优化后 p95 | 加速比 / 变化 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `r1.cli_version_cold_ms` | 7 | 128.072 ms | 130.642 ms | 75.873 ms | 84.222 ms | **1.688x** (-40.76%) |
| `r1.cli_dump_config_nocache_ms` | 5 | 208.443 ms | 210.823 ms | 201.608 ms | 204.481 ms | **1.034x** (-3.28%) |
| `r1.app_boot_preflight_120rows_ms` | 25 | 31.477 ms | 35.295 ms | 2.742 ms | 3.005 ms | **11.480x** (-91.29%) |
| `r1.app_boot_read_plugin_meta_40x_ms`（`PluginPackages.metaOf`） | 25 | 40.769 ms | 43.016 ms | 0.759 ms | 1.064 ms | **53.714x** (-98.14%) |
| `r1.app_boot_read_plugin_meta_direct_40x_ms`（无状态直读对照） | 25 | 40.769 ms | 43.016 ms | 40.459 ms | 44.191 ms | 1.008x (-0.76%) |
| `r1.app_boot_resolver_compile_lookup_ms`（隔离内热态复装） | 20 | 74.201 ms | 74.792 ms | 2.361 ms | 2.702 ms | **31.428x** (-96.82%) |

## Opt Round 2 基线与结果

Opt Round 2 基线数据在 `win32`（`x64`）与 Node `v24.24.0` 环境下基于 `opt/r1-green` 锚点，采用**真实生产调用形态**（真实 `defineTool()` + `projectToolSchema()`、真实 `createDetachedSession()`、非对称 `(frozenBaseline, freshUnfrozenHeader)` 比较、每轮新建 `[...frozenHistory, freshMsg]` 数组以及端到端 `toPiContext()` -> `bindThinkingToPrefix()`）同口径采集。全部受控上游共享文件修改（`packages/core/{tools,session-store,system-prompt}`、`packages/llm/{llm,llm-pi-ai}`、`packages/compaction/compaction-basic`、`packages/mcp/mcp-client`）均已登记于[Avenlo 基础改造台账](avenlo-base-modifications.zh.md)。

**瓶颈根因归因（`Explain the Number`）与健全性底座**：
- **健全性底座（`packages/util/values/src/index.ts`、`packages/core/tools/src/schema.ts`、`packages/mcp/mcp-client/src/tools.ts`）**：`deepFreeze()` 采用按子树反向传播纯度算法，确保即使同级字段包含 `AbortSignal`，纯子树（如 `projectedOptions.tools`）仍可记入 `isDeepFrozen`，同时严格拒绝 `Proxy`（经浏览器安全 `node:util` `types.isProxy` + 冻结后描述符检查封死 `preventExtensions` TOCTOU）、跨 realm 原型、稀疏数组、内置可变容器、函数、Symbol、非枚举属性与存取器。`defineTool()` 与 `createMcpToolDefinition()` 在注册阶段对编译后的 `parameters` 执行快照分离与 `deepFreeze`，打通下游全部 LLM 热路径的真实生产缓存命中。
- `r2.estimate_request_50tools_120msgs_10x_ms`（**4.257x**，`-76.51%`）：`packages/llm/llm/src/estimate.ts` 新增三层 `isDeepFrozen` 门控 `WeakMap` 缓存（外层 `ToolSchema[]`、单 `ToolSchema` 与单 `parameters` 配合零分配 ECMA-262 JSON 字符串计价）及单消息缓存，将 10 次真实 `fitOutputCap` 形态调用（`[...119 frozen msgs, 1 fresh msg]` + 50 个新建 `defineTool` 包装）从 `1.737 ms` 压至 `0.408 ms`。
- `r2.assistant_stream_push_5k_deltas_ms`（**3.858x**，`-74.08%`）：`packages/llm/llm/src/assistant-stream.ts` 为标准 `text-delta`、`reasoning-delta` 与 `tool-call-delta`（含与不含 `name`）新增描述符预检、零 getter 回退与 `Proxy` 安全快路径，全部 `TypeError` 抛错收敛于单一慢路径（`verify-typed-errors` 0 违规），并经由 `util/values` 有界扁平冻结校验保持 `isDeepFrozen` 一致。5,000 片真实增量由 `8.109 ms` 降至 `2.102 ms`（非标准键序第三方输入干净回退慢路径）。
- `r2.precompact_first_invalidate_20x_ms`（**16.156x**，`-93.81%`）：`packages/compaction/compaction-basic/src/precompact.ts` 将已验证的连续区间绑定至模块私有 `WeakMap` 中的精确 `(PreCompactionKey, Session)` 身份（阻断展开克隆与跨会话伪造）并将 `toolsDigestCache` 门控在 `isDeepFrozen()` 之上，将 20 次真实 `Session` 100 消息的 `start` + `invalidateIfSuperseded` 从 `4.136 ms` 压至 `0.256 ms`。
- `r2.header_equals_50tools_100x_ms`（**14.593x**，`-93.15%`）：`packages/core/session-store/src/request-header.ts` 先执行 `callConfigEquals` 再判 `a === b`（`NaN` 安全），校验精确标准键序与数据描述符，并新增受 `isDeepFrozen` 门控的 `parameters` 序列化 `WeakMap` 缓存，使 `agent-loop` 真实非对称比较（深冻结基线 vs 新建未冻结 50 工具 `defineTool` 头）从 `15.600 ms` 降至 `1.069 ms`。
- `r2.system_prompt_assemble_50tools_20x_ms`（**7.446x**，`-86.57%`）：`packages/core/system-prompt/src/deep-frozen-plain.ts` 校验宿主 realm `Object.prototype` / 稠密 `Array.prototype` 深冻结纯对象图（拒绝 `Proxy`、可撤销代理、稀疏数组、`null` 原型与存取器），令 `SystemPrompt.assemble()` 在 50 个真实 `defineTool()` 定义上跳过 `structuredClone(parameters)`，将 20 次装配从 `5.689 ms` 降至 `0.764 ms`。
- `r2.prefix_binding_50tools_60msgs_20x_ms`（**2.464x**，`-59.42%`）：`packages/llm/llm-pi-ai/src/context.ts` 对深冻结输入记忆化并深冻结转换后的 `PiTool`/`PiTool[]` 与纯文本/助手/开发者 `PiMessage` 投影，向 `packages/llm/llm-pi-ai/src/prefix-binding.ts` 的流式 SHA-256 及 `isDeepFrozen` 门控 JSON/header/chain 摘要缓存（含逐元素工具序列化）提供真实命中，将 20 次端到端 `toPiContext` -> `bindThinkingToPrefix`（`[...59 frozen msgs, 1 fresh msg]` + 50 新建 `defineTool` 包装）由 `5.577 ms` 压至 `2.263 ms`。

| 指标 | 样本数 | 优化前中位数 | 优化前 p95 | 优化后中位数 | 优化后 p95 | 加速比 / 变化 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `r2.estimate_request_50tools_120msgs_10x_ms` | 25 | 1.737 ms | 1.808 ms | 0.408 ms | 0.554 ms | **4.257x** (-76.51%) |
| `r2.assistant_stream_push_5k_deltas_ms` | 15 | 8.109 ms | 10.156 ms | 2.102 ms | 3.609 ms | **3.858x** (-74.08%) |
| `r2.precompact_first_invalidate_20x_ms` | 25 | 4.136 ms | 6.741 ms | 0.256 ms | 0.332 ms | **16.156x** (-93.81%) |
| `r2.header_equals_50tools_100x_ms` | 25 | 15.600 ms | 16.072 ms | 1.069 ms | 1.619 ms | **14.593x** (-93.15%) |
| `r2.system_prompt_assemble_50tools_20x_ms` | 25 | 5.689 ms | 8.500 ms | 0.764 ms | 1.054 ms | **7.446x** (-86.57%) |
| `r2.prefix_binding_50tools_60msgs_20x_ms` | 25 | 5.577 ms | 8.010 ms | 2.263 ms | 4.626 ms | **2.464x** (-59.42%) |

## Opt Round 3 基线与结果

Opt Round 3 基线数据在 `win32`（`x64`）与 Node `v24.24.0` 空闲 CPU 环境下，基于 `opt/r2-green` 锚点使用完全一致的 `scripts/bench-avenlo-opt.ts --round=3` 负载同口径采集 `before` 与 `after`。全部位于 `packages/compaction/{compaction-basic,compaction-tool-result-pruner}` 的受控上游共享文件修改均已登记于[Avenlo 基础改造台账](avenlo-base-modifications.zh.md)。

**瓶颈根因归因（`Explain the Number`）与质量/安全跃迁（`D5-P2 / D5-P3 / D5-P4`）**：
- `r3.agent_fold_detect_select_20x_ms`（**1.245x**，`-19.69%`）：`packages/compaction/compaction-basic/src/agent-fold.ts` 清除全部 24 处 `!` 非空断言、将 `detectSubtaskSpans` 从 3 遍折叠为无中间边界数组的单遍线性扫描，并开放可选预计算 `spans` 接入 `packages/compaction/compaction-basic/src/index.ts`（`pickProactiveSelection`），在生产连续主动+长程折叠选择中彻底消除第二次全表扫描。`packages/compaction/compaction-basic/src/{index,region}.ts` 另通过绑定 `requestHeader` 的修订戳校验 `MeasuredSurfaceSnapshot` 合并压力、截断重试、手动与折叠路径的重复 `tokenMeter.measure()`，并配合单遍 `unreadStepIndex` 与 `replayMessages` 复用。
- `r3.summarizer_extract_format_300msgs_10x_ms`（**1.629x**，`-38.61%`）：拆出 `summarizer-anchors.ts`（824 行）与 `summarizer-anchors-format.ts`（348 行），将 `summarizer.ts` 由 1,602 行精简至 606 行；以单遍惰性工具参数解析、零分配 `forEachTrimmedLine()` 与线性时间抗 ReDoS 定位符/路径/校验解析器（50–100 KB 恶意输入 `< 50 ms`）替换双次 `JSON.parse` 与回溯正则；并落地 Tier-1 溢出优先分配（在 >6k 字符 Tier-2 噪声溢出下 `spillLocators`、`openErrors`、`rejectedApproaches`、`constraintsAndDecisions` 100% 存活，探针 `P7` 从 `0/11` 跃升至 `11/11`）。
- `r3.pruner_stale_read_400_20x_ms`（**2.418x**，`-58.65%`）与 `r3.pruner_stale_read_disjoint_400_20x_ms`（**4.106x**，`-75.65%`）：`packages/compaction/compaction-tool-result-pruner/src/interval-skyline.ts`（`SingleWitnessIntervalSkyline`，由 `layer1-planners.ts` 重导出）以精确降序并行数组天际线替换原 $O(R^2)$ 嵌套过时读扫描，覆盖查询为 $O(\log K)$、逆序扫描顺序自顶向下读取退化为 $O(1)$ 尾部 `push`（400 次分离读由 `11.071 ms` 降至 `2.696 ms`），任意乱序插入最坏情形为 $O(K)$ 并行数组 `splice` 移位；并配合 `tool-parsers.ts` 提升正则、快路径解析与 `Object.defineProperty` 保留自有 `__proto__` 键。重叠读剩余约 5.4 ms 为线性 $O(R)$ 路径/行号提取与提示格式化开销。
- `r3.pruner_spill_40x16kb_ms`（**1.277x**，`-21.67%`）：度量 `AutoSpillManager` 默认 `'async'` 模式（`maxConcurrency: 8` + `flush()` 屏障），结合 `spill-locators.ts`（274 行，线性抗 ReDoS 定位符解析）、Windows NT/Win32/UNC/NUL fail-closed 路径护栏（`config.ts`）、无竞态目录清理、`committedFileBytes` 64 MiB 单会话回滚记账及 Windows/自定义/外部目录符号链接重验。**口径透明说明**：`ToolResultPruner.pruneSession()` 刻意固定采用 `new AutoSpillManager({ writeMode: 'sync' })` 以确保同步调用方无需等待屏障即可立即读取落盘路径（`ToolResultPruner.flushPendingSpills()` 提供前向兼容屏障；同步路径获得 POSIX 自动目录校验缓存与全套安全加固，而非异步队列重叠收益）。`eval-compaction-probes.ts` 由 6/6 扩展至 **8/8 全部通过（`P1`–`P8`，`llmCalls = 0`）**，其中 `P8` 同时覆盖异步 `AutoSpillManager`（`12/12` 无损、`0` ENOENT、`0` 残留）与同步 `ToolResultPruner`。

| 指标 | 样本数 | 优化前中位数 | 优化前 p95 | 优化后中位数 | 优化后 p95 | 加速比 / 变化 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `r3.agent_fold_detect_select_20x_ms` | 25 | 0.721 ms | 1.500 ms | 0.579 ms | 1.029 ms | **1.245x** (-19.69%) |
| `r3.summarizer_extract_format_300msgs_10x_ms` | 20 | 12.069 ms | 14.686 ms | 7.409 ms | 9.100 ms | **1.629x** (-38.61%) |
| `r3.pruner_stale_read_400_20x_ms` | 25 | 13.092 ms | 16.525 ms | 5.414 ms | 6.420 ms | **2.418x** (-58.65%) |
| `r3.pruner_stale_read_disjoint_400_20x_ms` | 25 | 11.071 ms | 13.783 ms | 2.696 ms | 3.114 ms | **4.106x** (-75.65%) |
| `r3.pruner_spill_40x16kb_ms`（`AutoSpillManager` 异步模式） | 10 | 41.641 ms | 44.854 ms | 32.616 ms | 35.160 ms | **1.277x** (-21.67%) |

## Opt Round 4 基线与结果

Opt Round 4 基线数据在 `win32`（`x64`）与 Node `v24.24.0` 空闲 CPU 环境下，基于 `opt/r3-green` 锚点使用完全一致的 `scripts/bench-avenlo-opt.ts --round=4`（`scripts/bench-avenlo-opt-r4.ts`）负载同口径采集 `before` 与 `after`。Opt Round 4 对[Avenlo 基础改造台账](avenlo-base-modifications.zh.md)治理范围内的上游共享文件零修改，全部运行期代码均位于 `packages/avenlo/memory` 与 `packages/avenlo/knowledge`。

**瓶颈根因归因（`Explain the Number`）与记忆 SOTA 质量跃迁（`D1`–`D4`）**：
- `r4.memory_recall_2k_20x_ms`（**1.207x**，`-17.16%`）：**口径透明说明**：本基准度量词法模式下的 `MemoryStore.recall()`，直接收益来自 `store-recall.ts` 复用预建 `visibleIdSet`/`byId` 索引、将 PPR 图扩展统一至 SQLite `card_entity_edges`（消除普通对话轮次的同步 `ensureGraphBuilt()` 扫描）并引入 `1 / sqrt(deg)` 枢纽阻尼（`runtime-db.ts` / `associative-consolidation.ts`），以及单遍融合 MemRL 30 天效用衰减与双时间有效性过滤（`validity.ts`、`memrl-rerank.ts`）。此外，top-64 双语合并截断（`MAX_BILINGUAL_MERGE_HITS`）与 `LOW_EVIDENCE_ABSTAIN`（`topRawLexicalScore < 1.2`）作用于 `renderRelevantContextDetailed` / 预步富化链路，`SemanticIndex.recall(..., { readOnly: true })`（默认 `maxNewEmbeddings = 1`）作用于混合语义召回模式。
- `r4.memory_remember_single_in_2k_10x_ms`（**1.301x**，`-23.14%`）：`store-persistence.ts` 与 `core-memory-dao.ts` 以单态字段比对（`sameMemoryRecord*`）、单遍 `reconcileWorkingRecords` 与显式 `{ dirtyRecordIds, deletedRecordIds }` SQLite 事务提交替代全量 JSON 对比及缺席删除重写，配合审计表上限裁剪（`memory_ops` 1 万条、`slot_history` 每槽 50 条）、`AvenloCoreDbService` SQLite 调优（`cache_size=-32000`、`temp_store=MEMORY`、`wal_autocheckpoint=1000`、`auto_vacuum=INCREMENTAL`、`win32` 与临时/内存库强制 `mmap_size=0`、`withRead()` 250 ms stat TTL），以及 `memory-admission.ts` 按正文键控的有界 LRU 特征缓存与无交集 IDF 精确短路（避免在每次变更克隆文档时对 1,200 条记录重复分词）。
- `r4.runtime_db_sync_records_500_ms`（**1.665x**，`-39.93%`）：`core-db-schema.ts` 删除只写不读的 `card_tokens` 冗余表（`DROP TABLE IF EXISTS card_tokens`），`runtime-db.ts` 移除其全部读写（`needsRebuild` 改以 `meta.commit_seq`、`card_entity_edges` 与 `temporal_slots` 判定），消除每次同步的词项表写入开销，同时保持 `card_entity_edges` 与 `temporal_slots` 语义完全一致。
- `r4.tombstone_record_forget_in_2k_20x_ms`（**17.863x**，`-94.40%`）：`tombstone-abstention.ts` 与 `core-db-schema.ts` 新增 `memory_tombstones.content_hash` 及复合索引 `idx_memory_tombstones_hash_scope`（剥离 `\p{Cf}` 零宽字符防复活），将 $O(N)$ 全表墓碑反序列化扫描降为 $O(\log N)$ SHA-256 索引查询，且零明文落盘 `entityKeyHashes`，并在 `forget()` 同事务内清理 `cue`/`turn` 情景线与 `ripple_alerts`。
- `r4.knowledge_read_slice_16mb_text_ms`（**25.725x**，`-96.11%`）：`packages/avenlo/knowledge/src/{raglite/originals,parsers-streaming,parsers-pdf,parsers-tabular,parsers-tabular-stream,raglite/store,raglite/sqlite-index}.ts` 实现基于文件句柄的流式按行切片（`slicePlainTextHandle` 在到达 `endLine` 时立即停止读取，单行严格 256 KiB 封顶，不再将 16–100 MiB 全量加载进内存，UTF-8 BOM/CRLF/CJK 边界安全且兼容 UTF-16/GB18030 回退）、64 KiB 流式 SHA-256 校验、`ByteBudgetSemaphore(128 MiB)` 同步内存预算并发控制、按需分段 PDF 传输（64 KiB 有界分块，避免 100 MiB 全量复制与缓冲分离，配合 `BytesPdfRangeTransport` 及 500 页部分索引）与有界流式 CSV/TSV 解析。
- **SOTA 质量门禁（`D1`–`D4`）**：落地 A-MAC 写时准入闸门（`memory-admission.ts`，豁免 `T0_OWNER`/`evidence.direct`、拦截迎合噪声、支持 `reinforce_existing`）、指令/约束护盾（`surprise-fade.ts`）、可抢占 L0–L3 协作空闲调度器（`idle-scheduler.ts`，L1 单帧 `<= 8 ms`、`notifyTurnStart()` 立即触发 `AbortController` 抢占、默认后台预算 `150_000`），以及持久化 `ripple_alerts` 与 1 跳因果信念反驳（`causal-belief-ripple.ts`）。`scripts/eval-memory-sota-opt.ts` 新增 3 项零 LLM/零外网对抗探针，将 `scripts/eval-memory-sota.ts` 扩展至 **9/9 全部通过**：`S7` 验证双时间冲突收敛（0 幽灵泄漏、`[historical]` 仅标注于 `<recalled_memory>`、`<core_memory>` KV-Cache 字节不变、权威护栏、1 跳因果信念涟漪反驳与 `ripple_alerts` 持久化）；`S8` 验证指令/约束护盾（`4/4`）、A-MAC 准入（`T0_OWNER`/迎合过滤/信任悬崖）、单遍 MemRL 30 天衰减及验证/通用记功（`0.8` vs `0.35`）、含当前技术栈让步子句的作用域 `feedback` 防火墙与采纳加权归责（`1.0` vs `0.25`）；`S9` 验证墓碑零复活（`idx_memory_tombstones_hash_scope`，0 复活）、2,000 条规模召回（`p95 < 15 ms`）、单行增量变更一致性、`<memory_index>` `omittedBuckets` 及 `verifyMemoryLedger` + 冷层 `loadMemoryRecordById`。空闲抢占、有界审计裁剪与 16 MiB 流式读取由专项单测/集成套件验证（`packages/avenlo/memory/tests/idle-scheduler.spec.ts`、`packages/avenlo/memory/tests/persistence-dirty-diff.spec.ts` 及 `packages/avenlo/knowledge/tests/streaming-large-files.spec.ts` + `scripts/bench-avenlo-opt-r4.ts`）。

| 指标 | 样本数 | 优化前中位数 | 优化前 p95 | 优化后中位数 | 优化后 p95 | 加速比 / 变化 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `r4.memory_recall_2k_20x_ms` | 15 | 39.391 ms | 49.022 ms | 32.633 ms | 45.136 ms | **1.207x** (-17.16%) |
| `r4.memory_remember_single_in_2k_10x_ms` | 8 | 136.854 ms | 153.259 ms | 105.192 ms | 118.070 ms | **1.301x** (-23.14%) |
| `r4.runtime_db_sync_records_500_ms` | 10 | 47.633 ms | 66.037 ms | 28.615 ms | 39.533 ms | **1.665x** (-39.93%) |
| `r4.tombstone_record_forget_in_2k_20x_ms` | 15 | 43.335 ms | 54.695 ms | 2.426 ms | 14.032 ms | **17.863x** (-94.40%) |
| `r4.knowledge_read_slice_16mb_text_ms` | 10 | 42.677 ms | 51.261 ms | 1.659 ms | 1.849 ms | **25.725x** (-96.11%) |

## Opt Round 5 基线与结果

Opt Round 5 基线数据在 `win32`（`x64`）与 Node `v24.24.0` 空闲 CPU 环境下，基于 `opt/r4-green` 锚点使用完全一致的 `scripts/bench-avenlo-opt.ts --round=5`（`scripts/bench-avenlo-opt-r5.ts`）负载同口径采集 `before` 与 `after`。全部受控上游桌面文件改动（含解决 W3 遗留 P2-1 的 `productName: 'Avenlo'` 原子打包改名以及 `web-document.ts`/`host-process.ts`/`ipc.ts`/`main.ts` 热路径改造）均已登记于[Avenlo 基础改造台账](avenlo-base-modifications.zh.md)。

**瓶颈根因归因（`Explain the Number`）与低延迟/稳态升级**：
- `r5.desktop_web_doc_range_head_100x_ms`（**6.700x**，`-85.07%`）：`apps/desktop/src/web-document.ts` 保留每次请求的实时 `realpath(directory)` 与 `realpath(target)` 符号链接轮换防线，同时落地针对 `HEAD` 与 `416` 的零读盘 `stat()` 快路径、针对 `206 Range` 的句柄精确切片读（`open()` + `fh.stat()` + `fh.read()`，并在并发截断时按 RFC 9110 返回 `416`）以及 `200`/`206` 零拷贝 `Uint8Array` 视图（彻底消除 4 MiB 全量读盘与 3 次缓冲复制）。`forwardWebRequest` 以单遍 `Set` 过滤替代 11 次 `Headers.delete`；`host-process.ts` 以 $O(1)$ 分块队列与代理对安全切片替代每行 64 KiB 字符串切片；`ipc.ts` 引入精确源前缀快路径；`main.ts` 单次计算 `updatePresentation` 且仅推送给存活 `mainWindow`。
- `r5.desktop_voice_cloud_120frames_ms`（**1.706x**，`-41.40%`）：`apps/desktop/src/voice-cloud.ts` 与 `packages/client/ui-avenlo-observation/src/client/voice-cloud.ts` 同步将内循环 `sin(4.7 * a - 3 * b - time)` 经 $\sin(u + v) = \sin u \cos v + \cos u \sin v$ 代数分离为逐帧 $O(\text{size})$ `Float32Array` 三角查表（减少 128× 逐像素三角函数调用，像素误差 `<= 1` 字节/通道），提升行列不变量并采用小端 `Int32Array` 打包写入，拆分为 `< 70` 行无嵌套三元助手并加入 `disposed` 守卫。配套落地 `win32-koffi.ts` 单例缓存、`ghost-spotlight-win32.ts` `WeakMap` HWND 缓存与无变更跳写、`skydive-window.ts` 浅相等去重与 16 ms 音量合批、`renderer/skydive.js` 缓存热区矩形，以及 `spotlight.html` 标注隐藏态 `animation: none`。
- `r5.pet_store_runtime_work_200x_ms`（**6.530x**，`-84.69%`）：`packages/avenlo/pet/src/{core-db-client,store,store-view-helpers,remote,index,store-text-helpers}.ts` 以缓存的 `PRAGMA data_version` + `localWriteSeqByPath` + 实时 `readFileIdentity` 门控 `needsPetRefresh`（对外部删库重建/重命名/覆写保持 `0 ms` 盲窗，同时消除每次 `runtime()` 的 `SELECT payload_json` 与 `JSON.parse`），消除 `changedPet()` 二次 `JSON.stringify`，并按变更类型拆分 `persisted|runtime|work|whisper` 使流式监听者在瞬态 tick 免于进入 `store.locked()`。配套落地桌面桌宠最小化/静止 FFI 门控与恢复重算（`pet-window.ts`、`pet-window-win32.ts`）、$O(1)$ 尾部 Base64 校验（`pet-ipc-validators.ts`）、零拷贝资源服务与 16 ms 窗口尺寸合批（`pet-desktop.ts`），以及消除闲置 60 fps RAF 空转（`pet-living-rig.ts`、`pet-edge-peek.ts`、`pet-document-layout.ts`、`pet-voice-pack.ts`）。
- `r5.observation_decode_fuse_project_25x_ms`（**3.124x**，`-67.99%`）：**口径透明说明**：`benchObservation` 每帧浅拷贝全新 `UiElementNode` 对象，确保 `skydive-elements.ts` 的 `WeakMap` 真实反映单帧 `project`→`format` 复用。`backend-window-codec.ts` 在 `readPngDimensions` 中仅扫描前 44 个有效 Base64 字符（消除数 MB 全串正则去空白）；`ui-tree-utils.ts` 以严格 7-bit ASCII（`Buffer.byteLength(raw, 'utf8') === raw.length`）零拷贝 `Uint8Array` 视图快路径解码规范 Base64 并在 `sanitizeUiText` 长度达标时短路 `Array.from`；`ocr-fusion.ts` 以 128 px Y 分桶空间索引 + 惰性文本归一化替换 $O(M \times N)$ 嵌套循环；`frame-budget.ts` 以 $O(\log D)$ 二分搜索替代 800 步线性循环；`skydive-input-verify.ts` 将未缓存的多 MB SHA-256 延后至 `input_ack` 之后；`skydive-structural-guards.ts` 跳过无换行 URI 的重复扫描；`win32-focus.ts` 新增按 `(hwnd, pid)` 建键的 500 ms TTL / 64 条有界 PID→exePath 缓存。
- `r5.voice_base64_and_pcm_resample_ms`（**5.474x**，`-81.73%`）：**口径透明说明**：所有 Electron 渲染进程均运行于沙盒隔离（`nodeIntegration: false, contextIsolation: true`，无 `globalThis.Buffer`），因此本指标诚实度量纯 JS 沙盒渲染进程 12-bit 查表编码路径（`packages/avenlo/voice/src/client/builtin-whale-voice.ts` 中的 `encodeBytesToBase64PureJs`，消除 32 KiB `String.fromCharCode(...subarray)` 展开与 `btoa` 开销；Node/preload 调用方自动命中原生 `Buffer.from(...).toString('base64')`）。配套采用直接索引 `Float32Array` 与小端对齐 `Int16Array` 视图配合能量早退（`edge-whale-tts.ts`、`controller-helpers.ts`）、单遍融合 PCM16→Float32+RMS 与 $O(1)$ `HeadQueue`（`client/aliyun.ts`、`client/aliyun-playback-queue.ts`）、开启套接字同步发送快路径（`aliyun/client.ts`）、清除死 SHA-256（`controller-spoken.ts`）、`/audio` WS `maxPayload: 256 * 1024` + 20 s 心跳看门狗（`routes.ts`），以及 10 s 稳定窗、抖动退避与致命鉴权快速失败（`asr-reconnect-policy.ts`、`aliyun/asr.ts`、`provider/aliyun-asr-tts.ts`）。

| 指标 | 样本数 | 优化前中位数 | 优化前 p95 | 优化后中位数 | 优化后 p95 | 加速比 / 变化 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `r5.desktop_web_doc_range_head_100x_ms` | 10 | 229.579 ms | 248.652 ms | 34.267 ms | 35.589 ms | **6.700x** (-85.07%) |
| `r5.desktop_voice_cloud_120frames_ms` | 15 | 36.513 ms | 36.914 ms | 21.398 ms | 21.499 ms | **1.706x** (-41.40%) |
| `r5.pet_store_runtime_work_200x_ms` | 10 | 26.049 ms | 34.239 ms | 3.989 ms | 5.206 ms | **6.530x** (-84.69%) |
| `r5.observation_decode_fuse_project_25x_ms` | 10 | 75.576 ms | 78.347 ms | 24.189 ms | 38.343 ms | **3.124x** (-67.99%) |
| `r5.voice_base64_and_pcm_resample_ms` | 10 | 294.784 ms | 301.764 ms | 53.854 ms | 59.143 ms | **5.474x** (-81.73%) |

## Opt Round 6 基线与结果

Opt Round 6 基线数据在 `win32`（`x64`）与 Node `v24.24.0` 空闲 CPU 环境下，基于 `opt/r5-green` 锚点使用完全一致的 `scripts/bench-avenlo-opt.ts --round=6`（`scripts/bench-avenlo-opt-r6.ts`）负载同口径采集 `before` 与 `after`。全部受控上游主题改动（`packages/client/ui-theme/src/styles/design-platform.css`、`AppearanceRow.module.css`、`FontSizeRow.module.css` 与 `settings-theme-controls.client.spec.ts`）均已登记于[Avenlo 基础改造台账](avenlo-base-modifications.zh.md)；`packages/client/ui-primitives/*` 与 `packages/client/tsdown.client.ts` 保持零改动。

**瓶颈根因归因（`Explain the Number`）、50 工具显示 UI 重构与实机多视口验收**：
- `r6.bundle_kit_katex_chunks_bytes`（**1.991x**，`-49.78%`，`-350.6 KB`）：`packages/client/ui-avenlo-kit/tsdown.config.ts` 新增 Rolldown 插件 `ui-avenlo-kit-dedupe-katex`，将 `katex` / `katex/*` 统一解析至 `ui-avenlo-kit` 自身 `package.json` 下的 `katex@0.18.7`，彻底消除 `mermaid@11.17.2` 携带的重复 `katex@0.16.47` 分块（`client.katex-runtime.js` `353,427 B -> 314 B`，产物内 `katex` 版本数 `2 -> 1`），且无需为 KaTeX 改动锁文件。
- `r6.bundle_avenlo_initial_entry_bytes`（**1.631x**，`-38.69%`，`-1.74 MB`）与 `r6.bundle_avenlo_initial_entry_gzip_bytes`（**1.822x**，`-45.12%`，`-354.7 KB` 传输体积）：通过解耦静态重导（`view-labels.ts`、`session-store-helpers.ts`、`companion-draft-storage.ts`、`memory-lazy-panels.tsx`、`KnowledgeSettingsLazy.tsx`）并配合 `React.lazy` 与 `packageFileExtras`（`lib/client.*.js`），将重型面板（`GraphTab` `-65%`、`QqCompanionPane` 及搭子工作台 `-32%`、`KnowledgeSettingsPage`/`KnowledgeIndexSearch` `-25%`）拆为按需分块（实机浏览器验证 12 个懒分块全部 HTTP `200` 加载），**即便叠加全部 50 个新增工具卡片仍大幅净减重**（9 个 `ui-avenlo-*` 入口总计 `6,201,213 B -> 4,536,792 B`）。
- `r6.graph_120node_highlight_50x_ms`（**1.490x**，`-32.87%`）：`packages/client/ui-avenlo-graph/src/client/{flow-highlight-store,graph-tab-helpers,GraphTab,GraphNodeView,GraphMaterialView,GraphChrome,GraphEdgeView}.ts(x)` 新增逐节点 `FlowHighlightStore.subscribeNode` 与命令式 `useImperativeFlowHighlight`，彻底消除悬停时的 $O(N)$ `computeViewNodes` 节点克隆（`lastClonedNodes` 由 `4,800 -> 0`）及 `GraphCanvasBody` 重渲染，抽离 `<GraphZoomControls>` 叶子组件、以 `WeakMap` 按 `state.nodes` 缓存几何版本号、`>= 60` 节点启用 `onlyRenderVisibleElements`，并在 `<= 880px` 卸载 `<MiniMap>`。
- `r6.pet_ledger_1000rows_render_ms`（**2.937x**，`-65.95%`）：`packages/client/ui-avenlo-pet/src/client/PetOrganizerLedgerRow.tsx` 将每行 `new Intl.DateTimeFormat(...)`（1,000 行触发 2,000 次构造）提升为惰性模块单例（产出字节完全一致的 `1,032,969` HTML 字符），配合 `PetOrganizerLedgerSection` ref 稳态回调、Pet/Observation/Support/Voice 设置页 `memo` 化，以及 60 Hz 音频电平隔离（`SkydiveVoiceLevelChannel`、`LiveChip` 离散快照与 `<LiveChipOrb>` 叶子订阅）。
- `r6.personal_todos_keystroke_30x_ms`（**77.197x**，`-98.70%`）：`packages/client/ui-avenlo-kit/src/client/useAvenloVirtualizer.ts` 封装 `@tanstack/react-virtual`（阈值门控、JSDOM/隐藏容器零高防抖、`keepMountedIndices`），落地于 `PersonalTodos`、`QqChatPanel`、`QqStickersPanel`、`QqMemoriesCard`、`QqLedgerPanel` 与 `KnowledgeFileRows`，配合 `memo(TodoRow)` 与 `useMemo(sortPendingTodos)`（400 条待办挂载 `<li>` 由 `400 -> 61`，30 次连续键入耗时 `1,011.97 ms -> 13.11 ms`）。
- **50/50 工具显示 UI 全面重构、线上语音 400 根因修复与多视口盲审**：在 `ui-avenlo-kit` 沉淀 5 套无 Cordis 依赖的 MIT 风格工具卡原型（`AvenloToolRow`、`AvenloKeyValueCard`、`AvenloActionChip`、`AvenloVisualCaptureCard`、`AvenloScriptCard`）与 5 项共享原语（遵循 Modern Web Guidance 的 `<details>`/`::details-content`、`container-type: inline-size`、`content-visibility: auto`），并在 6 大特性插件的 Cordis `'tool.call.toolview'` 注册全部 50 个 Avenlo 工具（恢复 Skydive 真缩略图与 Shiki 脚本高亮，彻底剥离原始 JSON、UUID、64 位 SHA-256、`untrustedUiWarning` 与 `<spoken>` 内部提示）。两轮实机无头浏览器多视口（`1440×900` 与 `390×844`，亮/暗双主题）核验 + 独立 `ui-critic` 盲审一并根治了：（1）`GET /plugins/avenlo-voice/settings` 线上 HTTP `400` 及语音 WS 断连根因（复用 `WebServer` 已签发 `peer`，实机 `200 OK` + 6 项真 `WebServer` 集成单测），（2）全仓缺失的 `--avenlo-card-shadow`、`--avenlo-meter-track`、`--dsw-alias-settings-canvas-fill` 与 `--dsw-alias-settings-well-fill` 令牌，（3）全部 10 处 `verify-css-selectors` 违例及 `ui-theme/tests` 25/25 跨包 CSS 契约，以及（4）搭子页首屏密度/移动端热区、桌宠气泡避让与设置弹窗深色层级。

| 指标 | 样本数 | 优化前中位数 | 优化前 p95 | 优化后中位数 | 优化后 p95 | 加速比 / 变化 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `r6.bundle_kit_katex_chunks_bytes` | 1 | 704,288 B | 704,288 B | 353,725 B | 353,725 B | **1.991x** (-49.78%) |
| `r6.bundle_avenlo_initial_entry_bytes` | 1 | 4,503,474 B | 4,503,474 B | 2,761,192 B | 2,761,192 B | **1.631x** (-38.69%) |
| `r6.bundle_avenlo_initial_entry_gzip_bytes` | 1 | 786,249 B | 786,249 B | 431,513 B | 431,513 B | **1.822x** (-45.12%) |
| `r6.graph_120node_highlight_50x_ms` | 20 | 0.864 ms | 1.376 ms | 0.580 ms | 0.833 ms | **1.490x** (-32.87%) |
| `r6.pet_ledger_1000rows_render_ms` | 10 | 157.891 ms | 201.128 ms | 53.758 ms | 76.042 ms | **2.937x** (-65.95%) |
| `r6.personal_todos_keystroke_30x_ms` | 10 | 1,011.974 ms | 1,096.979 ms | 13.109 ms | 22.406 ms | **77.197x** (-98.70%) |

## Opt Round 7 基线与结果

Opt Round 7 基线数据在 `win32`（`x64`）与 Node `v24.24.0` 空闲 CPU 环境下，基于 `opt/r6-green` 锚点使用完全一致的 `scripts/bench-avenlo-opt.ts --round=7`（`scripts/bench-avenlo-opt-r7.ts`）负载同口径采集 `before` 与 `after`。全部 12 项受控上游文件改动（`packages/util/file-operations/*`、`packages/fs/tool-fs-search/*`、`packages/mcp/mcp-client/*`）均已登记于[Avenlo 基础改造台账](avenlo-base-modifications.zh.md)；`packages/avenlo/qq/*` 为纯 Avenlo 自有代码。

**瓶颈根因归因（`Explain the Number`）与并发/稳态升级（`D6-P4`）**：
- `r7.fs_list_310entries_ms`（**12.510x**，`-92.01%`）：`packages/util/file-operations/src/index.ts` 在按 `.toString()` 跨 realm 序列化的零闭包 `fileOperation()` 内升级 `case 'list':`，采用 `fs.readdir(path, { encoding: 'utf8', withFileTypes: true })`、单次 `parentReal` 解析、池前精确下界 `maxMessageBytes` 截断（`effectiveCount` + `firstErrorIndex` 早停）与内联 32 并发工作池，对非符号链接常规文件/目录跳过逐条 `fs.realpath()` 系统调用，同时保留 `probe(real)` `stat`、符号链接/路径穿越/旧式字符串 mock 回退、按排序位置确定性首错与大小上限语义以及裸 `node:vm` + `new Function` 零闭包隔离（`operation-source.spec.ts`）；并配套单次匹配零拆分 `literalEdit` 与无损整数二元组 Dice 上界剪枝。
- `r7.search_parse_retain_sample_ms`（**7.433x**，`-86.55%`）：`packages/fs/tool-fs-search/src/{search-core,grep,glob}.ts` 在 `previewLine` 新增数学无损的 `line.length * 3 <= maxBytes` 快路径，在 `retainGrepMatches` 无上下文分支于 `maxMatches` 处停止 `previewLine` 与对象克隆（8k 命中减少 32× 分配并保持与 `ItemRetainer.finish()` 完全一致的 `omitted.kind = 'exact'` 结构），在带上下文分支以 `Uint8Array` + `lastRetainedIndex` 有界窗口替代双 `Set<number>`，在 `parseGrepMatches` 以 `indexOf('\n')` 扫描替代 `stdout.split('\n')` 与尾部正则，在 `applyGrepTool` 通过调用私有 `WeakMap` 跨 `render`/`presentationMeta`/`post-execute` 复用单次截断结果，并在 `sampleAcrossTopLevel` 原地推进轮转索引消除每轮对象与 Map 重分配。
- `r7.mcp_sync_40tools_5cycles_ms`（**6.684x**，`-85.04%`）：**口径透明说明**：预热轮次会填充模块级 512-LRU 缓存，因此正式计时样本度量的是热态 LRU 重连稳态（5 轮计时同步期间 0 次冷态 Ajv 编译与 schema 精简），且 `buildMcpFixtureTools(40)` 在全部 40 个工具间复用同一结构化 `outputSchema` 模板；首次冷连接收益则来自 `stableDigestValue`（单次 SHA-256）与 `freezeDetachedParameters`。`packages/mcp/mcp-client/src/{schema-cache,freeze-parameters,tools}.ts` 引入 `stableDigestValue`（长度前缀规范流式单次 SHA-256 替代每节点 `createHash('sha256')`）、512 容量真 LRU 缓存 `compactToolInputSchemaFrozenCached` 与 Ajv `compileOutputCheckCached`（512 次淘汰后轮转共享 `AjvJsonSchemaValidator`、对任意顶层及嵌套 `$id`/`$anchor`/`$dynamicAnchor` schema 独立隔离编译，并对环/菱形 DAG/getter/`.toJSON()`/`>64 KiB` 输入自动旁路，同时保持公开 `compactToolInputSchema` 返回全新可变对象）以及 `freezeDetachedParameters` 的 $O(1)$ `isDeepFrozen` 快路径；100% 守恒 KV-Cache（`toolLoading: 'eager'`、`freezeToolsDuringSession: true`、会话期零工具漂移）。
- `r7.qq_onebot_500frames_200rpc_ms`（**2.203x**，`-54.61%`）：`packages/avenlo/qq/src/{onebot-client,qq-onebot-codec}.ts` 通过字符串感知无正则线性扫描 `hasLongIntegerLiteral` 为 `parseOneBotJsonFrame` 落地快路径（95%+ 普通帧直走 1 参数 `JSON.parse`，含 `>= 16` 位长整型或科学计数法非安全整型走模块单例 `oneBotIdReviver` 零闭包保留原始字面量），新增有界在途 RPC 并发（`maxInFlight = 64`）+ $O(1)$ 紧缩 FIFO 背压队列（`maxQueued = 256`、`ONEBOT_QUEUE_OVERFLOW`、`setSilentLatch(true)` 即时清空阻断项、完整支持中止/断连清理）、可选 ±20% 抖动指数退避（`reconnectJitterRatio`）与 10 s 稳定窗防重连风暴，并优化 `unescapeCqValue`（`!raw.includes('&')`）与 0/1 段 `renderSegmentsToText`。
- `r7.qq_queue_coalesce_voice_ms`（**7.891x**，`-87.33%`）：**口径透明说明**：预热轮次会填充模块级 `cachedSilkCodecPromise`，因此正式计时样本执行 0 次失败的动态 `import('silk-wasm')` 探测（优化前为每样本 20 次）并命中 19/20（95%）语音 LRU 缓存（构成 `-19.426 ms` 降幅的主要来源），而冷态 TTS 与 `GroupBatchCoalescer` 的 256 群上限由单元测试覆盖。`packages/avenlo/qq/src/{scope-turn-queue,group-coalescer,voice-queue}.ts` 将 `ScopeTurnQueue` 的无界 $O(N)$ Promise 链重构为每作用域 $O(1)$ 单槽折叠（先挂载 `lane.pending` 再触发 `abort()` 防同步重入悬挂，新消息顶替待执行槽时立即触发 `onSupersededBeforeStart` 不再堆积阻塞），`isNearDuplicateGroupReply` 改为单次归一化与惰性二元组复用并给 `GroupBatchCoalescer` 增加 256 群上限淘汰，`createQqVoiceQueue` 落地模块级 `silk-wasm` 探测缓存与按编解码器隔离的 WAV/SILK 编码结果 LRU 缓存。

| 指标 | 样本数 | 优化前中位数 | 优化前 p95 | 优化后中位数 | 优化后 p95 | 加速比 / 变化 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `r7.fs_list_310entries_ms` | 10 | 55.407 ms | 57.753 ms | 4.429 ms | 22.614 ms | **12.510x** (-92.01%) |
| `r7.search_parse_retain_sample_ms` | 15 | 16.189 ms | 17.249 ms | 2.178 ms | 4.177 ms | **7.433x** (-86.55%) |
| `r7.mcp_sync_40tools_5cycles_ms` | 10 | 74.484 ms | 91.495 ms | 11.143 ms | 16.085 ms | **6.684x** (-85.04%) |
| `r7.qq_onebot_500frames_200rpc_ms` | 15 | 4.283 ms | 5.221 ms | 1.944 ms | 2.302 ms | **2.203x** (-54.61%) |
| `r7.qq_queue_coalesce_voice_ms` | 15 | 22.245 ms | 23.851 ms | 2.819 ms | 3.968 ms | **7.891x** (-87.33%) |

## Opt Round 8 基线与结果

Opt Round 8 基线数据在 `win32`（`x64`）与 Node `v24.24.0` 环境下，基于 `opt/r7-green` 锚点使用完全一致的 `scripts/bench-avenlo-opt.ts --round=8`（`scripts/bench-avenlo-opt-r8.ts`）确定性仓库扫描同口径采集 `before` 与 `after`。Opt Round 8 对[Avenlo 基础改造台账](avenlo-base-modifications.zh.md)治理范围内的上游共享文件零修改，全部园艺清理、死代码删除、超大单文件拆解与静默 catch 清除均位于 Avenlo 自有包、`apps/desktop` Avenlo 自有文件（并将新拆出的 2 份桌面助手登记入 `scripts/avenlo-gates/base-mod-ledger.ts`）及 `scripts/` 内。

**瓶颈根因归因（`Explain the Number`）与 Poteto `gardener` 大扫除（`Minimize Reader Load` + `Comment Sicko`）**：
- `r8.ratchet_ceiling_total_lines`（**1.315x**，`-23.98%`，净减 `22,389` 棘轮行）与 `r8.ratchet_entry_count`（**1.177x**，`-15.07%`，`73 -> 62` 个文件）：将 12 份头部超大 Avenlo 单文件拆解为内聚无环助手模块并通过 30 秒阅读负担测试，从 `scripts/avenlo-file-size-ratchet.json` `legacyCeilings` 彻底移除 11 份已拆解单文件（全部满足新文件行数/字节/AST 语句三上限），将 58 份剩余条目收紧至精确逻辑行数（含 `companion/src/store.ts` 上限 `1,486 -> 965` 行），另有 4 份原已精确的条目保持不变（共 `58 + 4 = 62` 份剩余条目，`countLogicalLines` 零松弛；**口径透明说明**：`bench-avenlo-opt-r8.ts` 按含文末换行符的原始 `\r?\n` 分割计行，因此 `actualSum = ceilingSum + 62`，对应 62 个文件零逻辑行松弛）。全部 12 份单文件拆解（优化前 -> 优化后实际逻辑行数）：`packages/avenlo/knowledge/src/raglite/sqlite-index.ts`（`2,543 -> 290` 行，8 模块无环 DAG）、`packages/client/ui-avenlo-memory/src/client/mount.ts`（`1,979 -> 496` 行）、`packages/avenlo/pet/src/remote.ts`（`1,901 -> 839` 行，完整保留 65 个 `@Remote` 方法与 `this.owner(signal)` 守卫）、`packages/client/ui-avenlo-pet/src/client/mount.ts`（`1,757 -> 446` 行）、`packages/client/ui-avenlo-memory/src/client/MemoryEntry.tsx`（`1,749 -> 632` 行；将 `usage/locales.ts` 重命名为 `token-usage-locales.ts` 解决了 Rolldown `client2.locales.js` 分块名冲突，使 `ui-avenlo-memory` 全部产物分块满足 `CLIENT_CHUNK_FILE` 约束）、`packages/avenlo/memory/src/index.ts`（`1,591 -> 472` 行）、`packages/avenlo/memory/src/store-recall.ts`（`1,480 -> 784` 行）、`packages/avenlo/pet/src/store.ts`（`1,467 -> 672` 行）、`packages/avenlo/companion/src/store.ts`（`1,451 -> 965` 行）、`apps/desktop/src/pet-desktop.ts`（`1,437 -> 782` 行）、`packages/client/ui-avenlo-graph/src/client/GraphTab.tsx`（`1,123 -> 795` 行）及 `packages/client/ui-avenlo-pet/src/client/PetPage.tsx`（`1,038 -> 698` 行）。
- `r8.max_avenlo_file_lines`（**1.455x**，`-31.29%`，`2,544 -> 1,748` 行）：拆解全仓第 1 大单文件 `sqlite-index.ts`（原始 `2,544` / 逻辑 `2,543` 行 -> `290` 行）将最大棘轮文件上限直降 796 行（当前最大为评测脚本 `scripts/eval-memory-sota.ts` 的 `1,748` 行）。
- `r8.silent_catch_ceiling_sum`（**1.386x**，`-27.87%`，`61 -> 44`，涉及文件 `32 -> 28`）：彻底清除 `packages/avenlo/graph/src/remote.ts` 全部 6 处 `.catch(() => undefined)`（改为显式结构化日志与类型化处理），并从 `legacySilentPromiseCatchCeilings` 移除 4 份已清零文件（`apps/desktop/src/ghost-spotlight.ts`、`apps/desktop/src/main.ts`、`packages/avenlo/graph/src/remote.ts`、`packages/avenlo/memory/src/internal-helpers.ts`）。
- `r8.dead_garden_targets_count`（**14.000x**，`-92.86%`，`14 -> 1`）：**口径透明说明**：`bench-avenlo-opt-r8.ts` 追踪的全部 13/13 项真实死代码/园艺目标均已彻底清零（`knowledge`/`graph` 休眠 `avenloToolDeferral` 与 `DEFERRED_KB_ADMIN_KEYWORDS`、`ui-avenlo-kit` 零调用 `AvenloButton`/`AvenloSwitch`、`apps/desktop` 死导出 `buildEditMenuItems`/`asPlainRecord`、`portability-lock.ts` 过期 `'apps/desktop/src/preload-skydive.ts'` 条目、`memory`/`knowledge`/`companion` 10 项零调用死导出与 `(R1)`/`(R2)` `Comment Sicko` 标签）；唯一剩余的 `1` 命中系 `packages/avenlo/memory/src/ops-log.ts:114` 在用函数 `readCommitHeadFromStmt`（在 `before` 与 `after` 中均被前缀正则 `\bexport function readCommitHead` 同样命中，为维持严格同口径可比性未回改基准正则）。

| 指标 | 样本数 | 优化前中位数 | 优化前 p95 | 优化后中位数 | 优化后 p95 | 加速比 / 变化 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `r8.ratchet_ceiling_total_lines` | 1 | 93,353 lines | 93,353 lines | 70,964 lines | 70,964 lines | **1.315x** (-23.98%) |
| `r8.ratchet_entry_count` | 1 | 73 count | 73 count | 62 count | 62 count | **1.177x** (-15.07%) |
| `r8.max_avenlo_file_lines` | 1 | 2,544 lines | 2,544 lines | 1,748 lines | 1,748 lines | **1.455x** (-31.29%) |
| `r8.silent_catch_ceiling_sum` | 1 | 61 count | 61 count | 44 count | 44 count | **1.386x** (-27.87%) |
| `r8.dead_garden_targets_count` | 1 | 14 count | 14 count | 1 count | 1 count | **14.000x** (-92.86%) |

## Opt Round 9 基线与结果

Opt Round 9 基线数据在 `win32`（`x64`）与 Node `v24.24.0` 环境下，基于 `opt/r8-green` 锚点使用完全一致的 `scripts/bench-avenlo-opt.ts --round=9`（`scripts/bench-avenlo-opt-r9.ts`）确定性 AST 与清单扫描同口径采集 `before` 与 `after`。Opt Round 9 对[Avenlo 基础改造台账](avenlo-base-modifications.zh.md)治理范围内的上游共享文件零修改，全部类型安全加固、静默 catch 清除、判别联合改造与 7 层结构化门禁均位于 Avenlo 自有包、`apps/desktop` Avenlo 自有文件与 `scripts/` 内。

**根因归因（`Explain the Number`）与 7 层防错结构化封死（`Encode Lessons in Structure`）**：
- `r9.silent_promise_catch_ceilings`（`44 -> 0`，`-100.00%`）与 `r9.silent_promise_catch_files`（`28 -> 0`，`-100.00%`）：彻底清除全仓剩余 28 份文件全部 44 处历史 `.catch(() => undefined | null | void 0)`，覆盖 `knowledge`（15 处，统一收口至 `nameOnly=true` 的 `cancelKnowledgeStream`/`ignoreKnowledgeFallbackError`）、`pet` + `ui-avenlo-pet`（12 处，统一 `lstatOptional`、`Promise.allSettled` 与中止感知日志）、`voice` + `memory` + `graph`（9 处）、`observation`（6 处，顺带根治 `packages/avenlo/observation/src/backend-macos.ts` 在 `openMacOSScreenRecordingSettings()` 失败时仍返回 `openedSettings: true` 的潜伏真 Bug）与 `apps/desktop/src/startup-bootstrap.ts`（2 处）。`scripts/avenlo-file-size-ratchet.json` 现已执行 `"legacySilentPromiseCatchCeilings": {}`（全仓零容忍）。
- `r9.avenlo_test_unknown_casts`（`4 -> 0`，`-100.00%`）：清除 Avenlo 测试套件中全部 4 处残留 `as unknown as` 双重强转（`voice/tests/webserver-peer-admission.spec.ts`、`ui-avenlo-explain/tests/readonly-ptc-toolcard.client.spec.tsx`、`ui-avenlo-knowledge/tests/knowledge-toolviews.client.spec.tsx`、`ui-avenlo-observation/tests/observation-toolviews.client.spec.tsx`），改用类型安全助手与真实 `PartialArguments.fromObject`/`PartialArguments.EMPTY`，并通过 `no-unknown-casts-in-avenlo-tests` 永久零容忍锁死。
- `r9.unencoded_historical_bug_gates`（`8 -> 0`，`-100.00%`）：新增 `scripts/avenlo-gates/historical-regressions.ts`（含 `historical-regressions-helpers.ts`）并接入 `scripts/verify-avenlo-invariants.ts`，将 Wave 0–3 与 Opt R1–R8 期间发现的 8 类真实历史缺陷永久下沉为第 2/3 层 AST 与产物门禁（`no-webserver-re-admit`、`no-static-t-in-toolview-inject`、`no-remote-http-in-preview-url-prefix`、`no-tool-call-images-slot-collision`、`no-runtime-tool-deferral-in-avenlo`、`no-non-null-assertion-in-avenlo`、`no-unknown-casts-in-avenlo-tests`、`no-non-client-chunk-files`），全面封堵同文件助手间接调用、对象展开、反斜杠协议相对 URL（`/\evil.example`）、`slots`/`defineTool` 别名与 `satisfies`/`!` 强转包裹绕过，配套 `scripts/tests/historical-regressions.spec.ts` 逐条实证每项规则在真实历史坏代码上必然失败拦截、在全仓 1,148 份干净源码上零误报通过。
- `r9.targeted_boolean_bag_and_boundary_smells`（`9 -> 0`，`-100.00%`）：将 `NapCatStartResult`（`packages/avenlo/qq/src/napcat-provisioner.ts`）及 4 个视觉扩展结果类型（`DualLayerOcrResult`、`BrowserLaneResult`、`VisionGrounderResult`、`L1ConnectorResult`，位于 `packages/avenlo/observation/src/types-extensions.ts`）由宽松 `ok: boolean` 布尔袋改造为严格判别联合以消灭非法状态；在 `packages/avenlo/plugin-state` 收窄 `avenlo/companion-updated` 为 `AvenloCompanionUpdatedKind`、增加运行期类型守卫过滤与入口校验并移除不可达 `ancestorIds.size > 0`（同步对齐 `packages/avenlo/companion/src/{events,tools}.ts`）；清除 `packages/avenlo/voice/src/index.ts` 内部冗余 `typeof ctx.on`/`inject`/`agents.list` 判空。

| 指标 | 样本数 | 优化前中位数 | 优化前 p95 | 优化后中位数 | 优化后 p95 | 变化 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `r9.silent_promise_catch_ceilings` | 1 | 44 count | 44 count | 0 count | 0 count | **-100.00%** (44 -> 0) |
| `r9.silent_promise_catch_files` | 1 | 28 count | 28 count | 0 count | 0 count | **-100.00%** (28 -> 0) |
| `r9.avenlo_test_unknown_casts` | 1 | 4 count | 4 count | 0 count | 0 count | **-100.00%** (4 -> 0) |
| `r9.unencoded_historical_bug_gates` | 1 | 8 count | 8 count | 0 count | 0 count | **-100.00%** (8 -> 0) |
| `r9.targeted_boolean_bag_and_boundary_smells` | 1 | 9 count | 9 count | 0 count | 0 count | **-100.00%** (9 -> 0) |

## Opt Round 10 长稳压测与最终发布审计

Opt Round 10 长稳压测数据在 `win32`（`x64`）与 Node `v24.24.0` 环境下，于最终合入版 R10 加固、3 轮深度后端与记忆 6 路零信任专项审查（6–0 PASS，均分 `9.87/10`）及 Windows 未签名打包核验完成后通过 `scripts/bench-avenlo-opt.ts --round=10`（`scripts/bench-avenlo-opt-r10.ts`）采集。当前状态：**待最终 6 评委终审签发（>= 9.7/10）**；最终 6 评委评分将在终审通过后落章。

**长稳压测与发布核验归因（`Explain the Number`）**：
- `r10.soak_memory_10k_cycle_ms`（中位数 `725.371 ms` / p95 `795.435 ms`，均值 `724.150 ms`，最小 `656.478 ms`，最大 `795.435 ms`，5 样本）：10,000 条记录规模 SQLite `MemoryStore` 长稳循环，每轮执行 20 次双语召回、5 次写入与 10 次墓碑遗忘，全程 `0` 复活。
- `r10.soak_knowledge_100mb_stream_slice_ms`（中位数 `4.757 ms` / p95 `5.033 ms`，均值 `4.702 ms`，最小 `4.382 ms`，最大 `5.033 ms`，5 样本）：100 MiB（`105,070,592 B`）UTF-8 文本流式 `slicePlainTextHandle` 切片，读取文件头部（`1..100`）与中部（`10001..10100`）且无需全量载入内存。
- `r10.soak_compaction_2k_events_ms`（中位数 `2.417 ms` / p95 `3.576 ms`，均值 `2.618 ms`，最小 `2.058 ms`，最大 `3.576 ms`，5 样本）：2,000 事件 `Session` 长稳压测，组合执行 `AgentFold` 主动+长程折叠选择、300 消息锚点与 1,000 次过时读天际线扫描。
- `r10.soak_heap_used_delta_bytes`（`9,899,928 B`，`+9.44 MiB`，1 样本）：连续 5 轮 2k 事件压测循环下的稳态 V8 `heapUsed` 增量（`start 438.65 -> end 448.09 MiB`，`rss 728.11 MiB`，较热冷 CoW 优化前 RSS 净降 `-106.40 MiB`），确认持续压缩负载下内存占用受控。
- `r10.final_bundle_initial_entry_gzip_bytes`（gzip `437,350 B`，原始 `2,782,221 B`，1 样本）：4 目标首屏入口产物在经历 R7–R10 加固后完整保持 R6 瘦身成果（相对 R6 前 `786,249 B` gzip / `4,503,474 B` 原始实现 **1.80x** / `-44.38%` gzip 与 **1.62x** / `-38.22%` 原始瘦身），其中 `katex-runtime` 为 `314 B` 且 `invalidChunks = 0`（含 `packages/avenlo/voice/lib/*.js`）。
- **Opt R10 深度记忆、后端与合入 UI 加固**：全包装器（`<core_memory>`、`<memory_update>`、`<memory_invalidation>`、`<memory_index>`、`<prospective_reminder>`、`<episodic_timeline_history>`、`<memory_conflict_clarify>`、`<subagent_workspace_snapshot>`、语音 `<memory>`）统一单源 XML/UTF-16/C0-C1-DEL 转义，根治代码块围栏 JSON 劫持与 `<memory_update>` 裁剪丢记录；落地分过敏原 `user::allergy:<allergen>` 隔离、个人居住地精准护栏、1 GB+ SQLite 热冷分层（`fact_id` 与 `idx_memories_status_updated` 逐状态冷窗查询较全表扫描提速 **150x**、2,000 条审计表上限、CoW 浅克隆）、A-MAC 数值/技术栈变更准入、`BEGIN IMMEDIATE` 事务内原子 `expected_rev` CAS、`AsyncLocalStorage` 逐调用召回证据、`0.20–0.30 ms` 10k 涟漪快照、`mcp-client` 冻结工具漂移重连句柄、`PetCoreDb` `evictIfFileReplaced()` 零盲窗、`readonly-ptc` 无沙箱 fail-closed、图谱 Windows NT `\??\*` 前缀拦截、全仓 `.catch(() => false|true|''|0|[])` 封杀、schema-v2 备份导出及 fail-closed 工作区/会话导入、`ExecutionGraphTab` 视口裁剪与结构化 `pet/revision-conflict` 处理。
- **Windows 未签名桌面打包实证（`2026-12-27T10-49-01.870Z-hUnF3I`）**：核验 `win-unpacked\Avenlo.exe`（`246,523,392 B` / `235.10 MiB`）、`deepseek-harness-0.4.0-alpha.1-win-x64-unsigned.exe`（`479,940,984 B` / `457.71 MiB`，`.blockmap` `498,267 B`），`smoke-packaged-runtime.ts --unsigned` 退出码 `0`（通过 CLI 离线插件装卸与 Office DOCX/XLSX/PPTX 全链路校验）。

| 指标 | 样本数 | 中位数 | p95 | 均值 | 最小 / 最大 | 压测范围 / 核验明细 |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| `r10.soak_memory_10k_cycle_ms` | 5 | 725.371 ms | 795.435 ms | 724.150 ms | 656.478 / 795.435 ms | 10,000 条 SQLite `MemoryStore` 长稳（20 双语召回 + 5 写入 + 10 墓碑遗忘 + 0 复活） |
| `r10.soak_knowledge_100mb_stream_slice_ms` | 5 | 4.757 ms | 5.033 ms | 4.702 ms | 4.382 / 5.033 ms | 100 MiB（`105,070,592 B`）UTF-8 `slicePlainTextHandle` 头部（`1..100`）+ 中部（`10001..10100`） |
| `r10.soak_compaction_2k_events_ms` | 5 | 2.417 ms | 3.576 ms | 2.618 ms | 2.058 / 3.576 ms | 2,000 事件 `Session` 长稳（`AgentFold` 主动+长程 + 300 消息锚点 + 1,000 读过时天际线） |
| `r10.soak_heap_used_delta_bytes` | 1 | 9,899,928 B (+9.44 MiB) | 9,899,928 B | 9,899,928 B | 9,899,928 / 9,899,928 B | 连续 5 轮 2k 事件稳态 V8 `heapUsed` 增量（`start 438.65 -> end 448.09 MiB`，`rss 728.11 MiB`） |
| `r10.final_bundle_initial_entry_gzip_bytes` | 1 | 437,350 B | 437,350 B | 437,350 B | 437,350 / 437,350 B | 4 目标首屏入口原始 `2,782,221 B`、gz `437,350 B`；`katex-runtime` `314 B`；`invalidChunks = 0` |

## 累计总账对比：release/dsh-0.4-avenlo vs release/dsh-0.4-avenlo-opt10

下表汇总从 `release/dsh-0.4-avenlo` 基线锚点推进至 `release/dsh-0.4-avenlo-opt10` 的全部十轮实证中位数与门禁结果，全部数值与前文各轮明细表严格一致。

| 轮次 | 优化域 | 基线（`release/dsh-0.4-avenlo` -> 上一绿点） | 终态（`release/dsh-0.4-avenlo-opt10`） | 实证收益 / 门禁 | 终审评分 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Opt R1 | 冷启动与 `app-boot` | CLI `128.072 ms`；dump `208.443 ms`；预检 `31.477 ms`；元数据 `40.769 ms`；解析器 `74.201 ms` | CLI `75.873 ms`；dump `201.608 ms`；预检 `2.742 ms`；`metaOf` `0.759 ms`；解析器 `2.361 ms` | CLI **1.688x**、dump **1.034x**、预检 **11.480x**、`metaOf` **53.714x**、复装解析器 **31.428x** | 6–0 PASS (9.80/10) |
| Opt R2 | LLM 热路径与 KV-Cache | 估算 `1.737 ms`；SSE `8.109 ms`；预压缩 `4.136 ms`；header `15.600 ms`；系统提示 `5.689 ms`；pi 前缀 `5.577 ms` | 估算 `0.408 ms`；SSE `2.102 ms`；预压缩 `0.256 ms`；header `1.069 ms`；系统提示 `0.764 ms`；pi 前缀 `2.263 ms` | 估算 **4.257x**、SSE **3.858x**、预压缩 **16.156x**、header **14.593x**、系统提示 **7.446x**、pi 前缀 **2.464x** | 6–0 PASS (9.72/10) |
| Opt R3 | 上下文压缩与裁剪 | 折叠 `0.721 ms`；锚点 `12.069 ms`；重叠 `13.092 ms`；分离 `11.071 ms`；落盘 `41.641 ms` | 折叠 `0.579 ms`；锚点 `7.409 ms`；重叠 `5.414 ms`；分离 `2.696 ms`；落盘 `32.616 ms` | 折叠 **1.245x**、锚点 **1.629x**（Tier-1 `11/11`）、重叠 **2.418x**、分离 **4.106x**、落盘 **1.277x**（探针 `8/8`） | 6–0 PASS (9.85/10) |
| Opt R4 | 记忆 SOTA 与流式知识库 | 召回 `39.391 ms`；写入 `136.854 ms`；同步 `47.633 ms`；墓碑 `43.335 ms`；16 MiB 切片 `42.677 ms` | 召回 `32.633 ms`；写入 `105.192 ms`；同步 `28.615 ms`；墓碑 `2.426 ms`；16 MiB 切片 `1.659 ms` | 召回 **1.207x**、写入 **1.301x**、同步 **1.665x**、墓碑 **17.863x**、16 MiB 切片 **25.725x**（SOTA `9/9`） | 6–0 PASS (9.65/10) |
| Opt R5 | 桌面、桌宠、视觉与语音 | 静态服务 `229.579 ms`；声云 `36.513 ms`；桌宠 `26.049 ms`；视觉 `75.576 ms`；语音 `294.784 ms` | 静态服务 `34.267 ms`；声云 `21.398 ms`；桌宠 `3.989 ms`；视觉 `24.189 ms`；语音 `53.854 ms` | 静态服务 **6.700x**、声云 **1.706x**、桌宠 **6.530x**、视觉 **3.124x**、语音 **5.474x**（`productName: 'Avenlo'`） | 6–0 PASS (9.67/10) |
| Opt R6 | 工具 UI、React 19 与产物瘦身 | KaTeX `704,288 B`；入口原始 `4,503,474 B` / gz `786,249 B`；图谱 `0.864 ms`；台账 `157.891 ms`；待办 `1,011.974 ms` | KaTeX `353,725 B`；入口原始 `2,761,192 B` / gz `431,513 B`；图谱 `0.580 ms`；台账 `53.758 ms`；待办 `13.109 ms` | KaTeX **1.991x**、原始 **1.631x** / gz **1.822x**、图谱 **1.490x**、台账 **2.937x**、待办 **77.197x**（+50/50 工具卡） | 6–0 PASS (9.58/10) |
| Opt R7 | 工具、检索、MCP 与 QQ | 目录枚举 `55.407 ms`；检索 `16.189 ms`；MCP 同步 `74.484 ms`；QQ OneBot `4.283 ms`；QQ 队列 `22.245 ms` | 目录枚举 `4.429 ms`；检索 `2.178 ms`；MCP 同步 `11.143 ms`；QQ OneBot `1.944 ms`；QQ 队列 `2.819 ms` | 目录枚举 **12.510x**、检索 **7.433x**、MCP 同步 **6.684x**、QQ OneBot **2.203x**、QQ 队列 **7.891x** | 6–0 PASS (9.97/10) |
| Opt R8 | Poteto `gardener` 大扫除 | `93,353` 棘轮行（`73` 文件）；最大 `2,544` 行；`61` 静默 catch；`14` 目标 | `70,964` 棘轮行（`62` 文件）；最大 `1,748` 行；`44` 静默 catch；`1` 目标（0 死代码） | 棘轮行 **1.315x**（-23.98%）、文件数 **1.177x**、最大文件 **1.455x**、静默 catch **1.386x**、死代码目标 **14.000x** | 6–0 PASS (9.77/10) |
| Opt R9 | 类型安全与 7 层门禁 | `44` 静默 catch（`28` 文件）；`4` 测试 `as unknown as`；`8` 未固化门禁；`9` 边界隐患 | `0` 静默 catch（`0` 文件）；`0` 测试 `as unknown as`；`0` 未固化门禁；`0` 边界隐患 | **全 5 项 -100.00%**（+8 项永久 AST/产物门禁与 `backend-macos` 根治） | 6–0 PASS (9.78/10) |
| Opt R10 | 长稳压测与发布终审 | R6 前入口 gz `786,249 B`（原始 `4,503,474 B`）；R9 后长稳压测与 Windows 打包 | 1 万条记忆 `725.371 ms`（p95 `795.435 ms`）；100 MiB 切片 `4.757 ms`（p95 `5.033 ms`）；2k 压缩 `2.417 ms`（p95 `3.576 ms`）；堆增量 `9,899,928 B`（`+9.44 MiB`，rss `728.11 MiB`）；入口 gz `437,350 B`（原始 `2,782,221 B`）；`Avenlo.exe` `235.10 MiB` / 安装包 `457.71 MiB` | 入口 gz **1.80x**（原始 **1.62x**）、`katex-runtime` `314 B`、`invalidChunks = 0`、`0` 复活、`smoke-packaged-runtime.ts --unsigned` 退出码 `0` | 待最终 6 评委终审签发（>= 9.7/10） |
