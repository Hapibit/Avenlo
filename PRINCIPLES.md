# Avenlo Design Principles

> 本文档是 Avenlo 的最高产品与架构裁决宪章（与 `GOALS.md` 配套）。
> **核心存在理由（别人为什么要用 Avenlo，而不是原生 `deepseek-harness` / Cherry Studio / Cursor）**：
> 1. **跑得更短、更准、总花费更低**：靠高命中 Harness + 跨会话避坑技能卡与长期记忆，同一复杂任务比别人少跑一半试错轮次；
> 2. **真正跨模型、去单厂商绑定**：底层仅借用 `deepseek-harness` 开放运行时，但产品层对 DeepSeek / OpenAI / Anthropic / Gemini / 阿里云百炼 / 智谱 / 本地 Ollama 一视同仁——换任何模型，你的记忆、技能卡、知识库与工作流 100% 留在本机无缝延续；
> 3. **全功能内置挂载 + 用户自主开关**：桌宠（完整 115 个 `.webm` 动作）、搭子、语音通话与 Skydive 看屏、QQ 跨端陪伴、知识库与离线 OCR、长期记忆、Graph/Explain 全部开箱内置挂载，用不用由用户自己在应用内开关决定，绝不逼用户折腾额外安装。
> 校验命令：`node "C:/Users/31973/.gemini/config/plugins/personal-skills/scripts/elemental-check.mjs" check . --require-all`

---

### P1: 少步数一次打中（核心价值）> 表面抠提示词字数或优先卷包体卫生
- **Conflict**: 当「花精力抠单轮提示词/动态增删工具/优先压安装包大小」与「先把『同一复杂任务跑得更短、更准、一次命中率更高』打穿」冲突时
- **Choice**: 永远把**端到端任务步数更少、一次成功率更高、总账单更低**作为第一优先级；会话内死守静态 `tools[]` 冻结保 KV-Cache（仅会话启动前按已启用能力静态裁剪）；包体瘦身只作为服务分发的工程卫生，绝不喧宾夺主
- **Why**: 没有用户会因为安装包小 200 MB 就换 AI 工具，用户留下来的唯一理由是“同一个活，用你这里跑得更快、更准、更省钱、不用反复教”；动态改工具表还会击穿长会话前缀缓存
- **Anti-pattern**: 运行时动态变更 `tools[]`、在工具示例里写错字段名（如 `from`/`to` vs `source`/`target`）、保留诱导不存在 `avenlo_tools_search` 的诊断提示、或把工程精力消耗在无感指标上却不跑真实任务步数对比
- **Enforcement**: test + CI gate + 真实云端模型端到端任务步数/成功率/总费用对比基准

### P2: 厂商中立平权（去 DeepSeek 单一依赖）> 沿用上游 DeepSeek 绑定
- **Conflict**: 当「图省事继续沿用上游 `deepseek-harness` 的 DeepSeek 默认绑定与硬编码兜底」与「做成真正厂商中立的多模型个人桌面助手」冲突时
- **Choice**: 仅复用 `deepseek-harness` 开放插件运行时作为底层基建，严禁在产品层把用户锁死在 DeepSeek——首启引导、默认对话、辅助模型、记忆抽取、知识库检索、扩展插件必须对主流云端与本地模型（OpenAI / Claude / Gemini / DeepSeek / 百炼 / 智谱 / Ollama）完全平权，绝不硬编码单一厂商模型兜底
- **Why**: 如果底层和体验都绑死 DeepSeek，用户直接用官方 `deepseek-harness` 即可，Avenlo 毫无独立存在价值；“换任何模型都不丢记忆、不换习惯、照样少步数高效干活”才是外部用户迁移的硬理由
- **Anti-pattern**: 首启弹窗写死“配置 DeepSeek 官方模型即可开始”、业务包硬编码 `'deepseek-official/deepseek-flash'` / `'gte-rerank-v2'`、或语音/控屏硬锁单一云厂商专属 Workspace ID
- **Enforcement**: lint + AST invariant gate + 多模型首启与路由回归测试

### P3: 模型语义判断 + 开箱语义召回 > 硬编码中文正则词表
- **Conflict**: 当「用 0-Token 硬编码中文正则做记忆捕获、更新与冲突过滤」与「由便宜同族辅助模型做结构化语义判断并配开箱轻量本地向量混合召回」冲突时
- **Choice**: 正则仅守安全与防重红线（凭据密钥拦截、零明文墓碑哈希、SQLite 原子事务、权限边界）；自然语言记忆捕获、归并、冲突裁决与项目避坑技能卡提炼交给便宜辅助模型，默认召回启用轻量本地向量 + BM25F 混合检索，并在对话流中透明展示可一键撤回
- **Why**: 676 处正则把「家里养了只猫」「最近在学 Rust」「接口改走 gRPC」等自然中文直接 0-Token 丢弃，导致“越用越懂你”彻底落空
- **Anti-pattern**: 继续往 `cues.ts` / `slots.ts` / `authority.ts` 叠写复杂负向前瞻正则，或在默认 `lexical` 模式下跳过被动语义召回
- **Enforcement**: lint + test + 20 题真实云端中文多轮对话 E2E 金标

### P4: 单一便宜辅助模型 + 单一硬预算锁 > 多处硬编码与静默回退主模型
- **Conflict**: 当「各子系统各自硬编码模型、各自维护预算账本或在失败时静默回退昂贵主模型」与「全站后台 LLM 任务统一收敛到单一 `AuxiliaryModel` 与单一硬预算锁」冲突时
- **Choice**: 预压缩摘要（`PreCompactionCache`）、记忆抽取、会话标题与扩展插件后台任务一律通过单一 `AuxiliaryModel`（跟随用户所选厂商的同族便宜模型或用户指定模型）与统一日预算上限执行；不可用或超额时明确降级跳过，绝不静默回退烧昂贵主模型
- **Why**: 4 套割裂账本和预压缩直调主模型会导致隐性烧钱，直接反噬“省总账单”的核心承诺
- **Anti-pattern**: 在 `PreCompactionCache` 或 `qq`/`voice` 中绕过 `AuxiliaryModel` 直调主模型，或在 `catch` 里静默回退 `primaryRoute`
- **Enforcement**: lint + AST invariant gate + unit test

### P5: 全功能内置挂载 + 应用内按需开关 > 拆包强迫用户另行安装
- **Conflict**: 当「为压缩安装包体积而把桌宠、搭子、语音通话、看屏控制或 QQ 拆离默认安装，要求用户自行下载安装」与「把 Avenlo 全部核心特色能力开箱内置挂载、由用户自己在设置里决定是否开启」冲突时
- **Choice**: 全部 Avenlo 核心与陪伴能力（桌宠 115 个 `.webm` 动作、搭子、语音通话、Skydive 看屏、QQ 跨端、知识库+离线 OCR、长期记忆、Graph/Explain）全部默认打进安装包并挂载；用不用是用户的自由，绝不靠拆包逼用户自己找插件装；高风险外设/控屏动作默认关闭且强制二次确认（`enableControl: false` + 强制 `confirmR2Action`）
- **Why**: 桌面宠物、语音陪伴、看屏协助与 QQ 跨端正是 Avenlo 的灵魂所在，拆出去不仅丢失产品辨识度，而且无法依赖外部 npm 安装；让用户开箱即见、自己决定开关才符合真实桌面产品体验
- **Anti-pattern**: 把桌宠/语音/QQ 拆出默认桌面安装包导致用户装完找不到入口与配置，或在未开启控屏时静默跳过安全确认
- **Enforcement**: CI gate + 打包产物与已安装实体实机全能力探活校验

### P6: 后端核心低入侵紧跟上游 + 前端 UI 壳自主极简 > 全仓硬分叉或前端迁就上游
- **Conflict**: 当「前端 UI 迁就上游开发者风格面板」与「全仓深度魔改上游微内核」冲突时
- **Choice**: 后端核心（`packages/core/*`、`llm`、`mcp`、`boot`）严守精准微创与 `avenlo-base-modifications.md` 台账约束，确保低成本跟进上游协议与安全更新；前端交互壳（首启、对话主界面、统一设置）由 Avenlo 自主打磨消费级极简体验，`packages/client/ui-primitives/*` 严格 0-diff
- **Why**: 消费级 30 秒开箱体验必须自主掌控，同时后端借势上游避免重复造运行时轮子
- **Anti-pattern**: 未登记台账修改 `packages/core/*`、修改 `ui-primitives/*`、或把 `ws-xxxxxxxx`/`RAGFlow`/`NapCat`/`tension` 等工程术语和 `CustomEvent` 双写开关留给普通用户
- **Enforcement**: CI gate（`base-mod-ledger.ts` + `ui-primitives` 0-diff）+ 实机多视口审查

### P7: 显式共享契约 > 零依赖伪解耦与跨包复制粘贴
- **Conflict**: 当「靠 `ctx.get` 鸭子探测和跨包复制 DDL/工具函数规避包依赖」与「抽出最小共享契约真相源由编译期强制校验」冲突时
- **Choice**: 跨包共享的 SQLite 核心表结构、墓碑归一化规则与服务端口必须收口到单一共享契约模块，由 TypeScript 编译期校验，禁止镜像拷贝与猜测式鸭子探测
- **Why**: 78 处 `ctx.get`、370 处 `typeof === 'function'` 与 86 处拷贝 DDL 已引发真实静默分叉（如 QQ 与 Companion 墓碑全角冒号不一致）
- **Anti-pattern**: 定义十余个猜测性可选字段的探测接口，或在多个包中手写“逐列一致”的 `CREATE TABLE` 拷贝
- **Enforcement**: type + AST invariant gate

### P8: 真实云端模型任务验收 + 商用合规安全 > 0-LLM Mock 自嗨与灰区捷径
- **Conflict**: 当「仅凭 0-LLM mock 单测宣称 SOTA、或靠禁商用素材/跳过安全确认凑演示效果」与「用真实云端模型端到端任务对比、商用合规资产与显式高危确认作发版底线」冲突时
- **Choice**: 0-LLM 单测只做底层回归；发版必须过真实云端模型对比基准（步数/成功率/总费用 + 20 题真实中文记忆金标）；全部 115 个桌宠 `.webm` 动作完整内置保留（附清晰 CC BY-NC-SA 4.0 非商用声明），清除第三方视频平台反爬爬虫，高危系统操作（R2）严禁静默绕过确认
- **Why**: 只有真实模型跑出来的硬对比数据才能回答“别人为什么要用 Avenlo”，只有合规与安全底线才能支撑公开传播与商业化
- **Anti-pattern**: 用 `maxLlmCallCount: 0` 跑分当产品优势证据、主包夹带 CC BY-NC-SA 动画或 B 站/抖音反爬脚本、或在控屏路径跳过 `confirmR2Action`
- **Enforcement**: release gate + real-LLM eval suite + license/security check
