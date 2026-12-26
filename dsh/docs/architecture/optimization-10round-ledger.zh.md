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
| Opt R2 | LLM 请求热路径、序列化、SSE 快路径与 KV-Cache 零开销 | 待开始 | `release/dsh-0.4-avenlo` | 待填充 | 待填充 | 待填充 |
| Opt R3 | 长上下文压缩、CJK 计价、AgentFold 与 5 级微压缩算法跃迁 | 待开始 | `release/dsh-0.4-avenlo` | 待填充 | 待填充 | 待填充 |
| Opt R4 | 记忆 SOTA 质量（双时间/准入/空闲调度/冷热分层）、SQLite 与 100 MB 流式知识库 | 待开始 | `release/dsh-0.4-avenlo` | 待填充 | 待填充 | 待填充 |
| Opt R5 | Electron 桌面端、桌宠动画、Skydive 视觉/UIA 与语音低延迟 | 待开始 | `release/dsh-0.4-avenlo` | 待填充 | 待填充 | 待填充 |
| Opt R6 | React 19 渲染性能、`@xyflow/react` 图谱、虚拟列表与前端产物瘦身 | 待开始 | `release/dsh-0.4-avenlo` | 待填充 | 待填充 | 待填充 |
| Opt R7 | 工具执行层、大仓检索编辑、MCP LRU 与 QQ 并发吞吐 | 待开始 | `release/dsh-0.4-avenlo` | 待填充 | 待填充 | 待填充 |
| Opt R8 | Poteto 深度代码园艺 `gardener` 大扫除（死代码、`Comment Sicko`、30s 阅读负担） | 待开始 | `release/dsh-0.4-avenlo` | 待填充 | 待填充 | 待填充 |
| Opt R9 | 类型安全、边界契约与 7 层结构化 AST/Lint/属性测试门禁 | 待开始 | `release/dsh-0.4-avenlo` | 待填充 | 待填充 | 待填充 |
| Opt R10 | 全栈极限长稳压测、Windows 打包终审与 `release/dsh-0.4-avenlo-opt10` 签发 | 待开始 | `release/dsh-0.4-avenlo` | 待填充 | 待填充 | 待填充 |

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
