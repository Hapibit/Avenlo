# Avenlo Project Goals

> 本文档按**「别人为什么要用 Avenlo」的真实价值优先级**排序（核心不可替代性优先于包体卫生）。
> 所有基线均采自当前主干基线（`2026-12-30`）源码与本地实测产物。
> 校验命令：`node "C:/Users/31973/.gemini/config/plugins/personal-skills/scripts/elemental-check.mjs" check . --require-all`

---

### G1: 核心护城河 ① — 同任务步数更少、更准、总花费更低的高命中 Harness（P0 最高优先）
- **Baseline**: 默认 `super-agent` 主会话常驻 62–70+ 全量工具（含 37–43 个 Avenlo 工具，未启用模块仍常驻）；存在 2,202 行僵尸延迟工具代码与幽灵 `avenlo_tools_search` 诱导；`avenlo_graph_patch` 示例写错字段导致必报错；`avenlo_explain_widget` 静默剥离 `on*` 造死按钮；Windows 跳过 `avenlo_readonly_ptc`；`PreCompactionCache` 直调昂贵主模型；常规 30 轮对话成本高于原生 DSH 0.4 `standard`，且真实云端任务对比基准 = 0 (2026-12-30)
- **Target**: 消除全部工具投毒/死按钮/幽灵工具诱导、打通 Windows 批量高效探索链路、按会话前已启用能力静态裁剪工具表（核心 ≤ 30 个且会话期 100% 冻结保 KV-Cache）、后台任务 100% 收口至单一 `AuxiliaryModel` + 单一硬预算锁；建立 **10 题真实云端多模型复合任务基准（读码改码/排障/资料综合分析）**，对比原生 `deepseek-harness` 0.4 `standard` 与纯对话工具实现：平均完成步数下降 ≥ 25%、端到端总任务费用下降 ≥ 20%、一次成功率 ≥ 原生基线
- **Guardrail**: 严禁运行中动态改 `tools[]` 破坏 KV-Cache；不得靠截断关键证据牺牲任务准确率；`packages/core/*` 保持精准微创并全量登记台账
- **Verify**: `pnpm run typecheck && pnpm run lint && pnpm run verify-avenlo-invariants`
- **Non-goals**: 不追求 0-LLM 离线 mock 分数，也不靠强压单轮输出字数损害答案质量

### G2: 核心护城河 ② — 去 DeepSeek 单一绑定 + 真正懂你且跨模型延续的本地记忆与避坑技能卡（P0 最高优先）
- **Baseline**: 首启 `WelcomePage` 与 `OnboardingModal` 写死仅引导 DeepSeek，业务代码多处硬编码 `'deepseek-official/deepseek-flash'`；`packages/avenlo/memory/src` 含约 676 处正则，自然中文聊天须先命中 `cues.ts` 5 组硬编码词表否则 0-Token 静默丢弃；默认 `embeddingMode='lexical'` 下 `pre-step` 自动召回不走向量也不走精排；真实云端中文多轮记忆 E2E 基准 = 0 (2026-12-30)
- **Target**: 解除首启、主路由与辅助模型对 DeepSeek 的硬绑定（支持 DeepSeek / OpenAI / Anthropic / Gemini / 百炼 / 智谱 / Ollama / OpenAI 兼容端点平权接入，切换任意模型记忆与技能卡 100% 本地无缝延续）；拆除硬编码中文捕获正则（仅保留安全/密钥/墓碑/原子边界 ≤ 25 条），改由便宜同族辅助模型做结构化记忆抽取、冲突裁决与项目避坑技能卡沉淀；默认启用开箱轻量本地向量 + BM25F 混合召回；聊天内提供克制的「新记住/已引用记忆·一键改或撤回」透明胶囊；新建 **20 题真实云端中文多轮记忆 E2E 金标** 达到捕获召回率 ≥ 85%、误记率 ≤ 10%、墓碑复活率 = 0%
- **Guardrail**: 零明文 SHA-256 墓碑防复活、SQLite 单库事务原子性、完整演化撤销与跨模型本地主权 100% 保持；后台抽取受统一日预算硬顶保护且绝不静默回退主模型
- **Verify**: `pnpm exec vitest run --maxWorkers=1 packages/avenlo/memory packages/client/ui-avenlo-memory`
- **Non-goals**: 不继续维护 0-LLM 离线中文词表猜语义

### G3: 差异化思考辅助闭环 — 知识库默认真挂载 + Graph/Explain 开箱零暗坑（P1）
- **Baseline**: `dsh-avenlo-knowledge` 与 `ui-avenlo-knowledge` 未接入 `packages/bundle/web-app` 与默认桌面包（被 `knowledge-standalone-wiring` 门禁阻断）；引用核验 `verifyCitationSpans` 未校验模型最终回答；`avenlo_graph_patch` 示例字段与执行器冲突；`avenlo_explain_widget` 静默删除 `on*` 不报错 (2026-12-30)
- **Target**: 知识库真正挂通默认桌面与 web-app 核心版（本地文档/代码/原生 PDF/Office 与内置 CPU 离线扫描件 OCR 全部开箱即用、跳原页/原行、回答级引用核验闭合）；Graph 与 Explain 说明书/校验器/自修链路 100% 闭合，零静默死按钮
- **Guardrail**: 双层离线 iframe CSP 沙箱零降级；不引入外网 CDN；本地资料与索引 100% 留在用户本机
- **Verify**: `pnpm exec vitest run --maxWorkers=1 packages/avenlo/knowledge packages/avenlo/graph packages/avenlo/explain`
- **Non-goals**: 不在核心版内置重型外部多用户 RAGFlow 运维面板

### G4: 30 秒厂商中立首启与极简消费级自主前端（P1）
- **Baseline**: 首启双重阻塞且只认 DeepSeek；核心能力散落 8 个入口、5–6 处独立密钥/授权位点；重复开关靠 `CustomEvent` 同步；存在 5 层手风琴嵌套与 `ws-xxxxxxxx`/`RAGFlow`/`NapCat`/`tension` 等工程术语；`README.md` 残留已删三模式旧文案 (2026-12-30)
- **Target**: 自主前端收口为单一 30 秒厂商中立首启向导（任选模型厂商填 Key 即开聊）+ 单一凭据/辅助模型/日预算中心；核心版主设置分区 ≤ 4 个、重复 `CustomEvent` 双写开关 = 0、首小时界面工程黑话 = 0、`README.md`/`README.en.md` 100% 实证同步；1440px 与 390px × 亮/暗双主题真实浏览器验收 0 阻断缺陷
- **Guardrail**: `packages/client/ui-primitives/*` 保持 0-diff；自主前端不破坏后端协议契约与 `doc-sync`
- **Verify**: `pnpm run typecheck && pnpm run lint && pnpm run doc-sync`
- **Non-goals**: 不为兼容旧 8 入口保留重复表单

### G5: 全能力开箱内置挂载 + 多端安全加固（桌宠/语音/看屏/QQ 全部内置、用户自主开关）（P1）
- **Baseline**: 此前 QQ 未接 `AuxiliaryModel`、缺失 `silk-wasm`、空 `PINNED_NAPCAT_SHA256` 镜像安装死锁、墓碑正则漏全角冒号且残留 B 站/抖音爬虫；语音看屏硬锁阿里云百炼且 Skydive 绕过 `confirmR2Action` (2026-12-30)
- **Target**: 将桌宠 + 搭子（**100% 保留全部 115 个 `.webm` 动作，附清晰 CC BY-NC-SA 4.0 声明**）、实时语音 + Skydive 看屏、QQ 手机跨端陪伴全部保留在默认桌面安装包与 `web-app` 默认挂载中，由用户在应用内自主开关（不要求额外安装）；同时补齐 QQ 辅助模型/`silk-wasm`/镜像 SHA-256 校验/全角冒号并彻底移除 B 站/抖音爬虫；补回控屏 R2 强制安全确认（零绕过）并解除语音单厂商硬锁
- **Guardrail**: 高危控屏默认关闭（`enableControl: false`）且 `confirmR2Action` 100% 强制；禁止在任何模块保留第三方视频平台反爬爬虫
- **Verify**: `pnpm run verify-avenlo-invariants && pnpm run constraints`
- **Non-goals**: 不为了压缩包体而拆走用户核心陪伴/桌宠/语音入口

### G6: 工程分发卫生 — 清除纯意外冗余与 `.blockmap` 增量自动更新（P2 卫生护栏，服务于 G1–G5）
- **Baseline**: Windows x64 安装包 460.29 MB，含生产包 `@deepseek-ai/*/src/`（52.51 MB）、CPU OCR 无用 GPU DLL（34.82 MB）、46 个多余语言 `.pak` 等纯意外冗余，且自动增量更新默认关闭 (2026-12-30)
- **Target**: 在**完整保留全部核心功能、内置离线 CPU OCR 与全部 115 个桌宠 `.webm` 动作**的前提下，清除纯意外构建冗余（源码目录、无用 GPU DLL、多余语言包），把全部 3 个独立子进程 Worker 加入 `asarUnpack`，并默认开启 GitHub Releases `.blockmap` 增量自动更新
- **Guardrail**: 打包与已安装实体冷启冒烟 100% 通过；绝不以牺牲任何产品功能换取包体数字
- **Verify**: `pnpm run verify-avenlo-invariants && pnpm run build`
- **Non-goals**: 不以包体大小限制核心功能与桌宠资源完整性
