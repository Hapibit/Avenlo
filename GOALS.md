# Avenlo Project Goals

> 本文档按**「别人为什么要用 Avenlo」的真实价值优先级**排序（P0 核心护城河 → P1 核心体验与闭环 → P2 工程分发卫生）。
> 所有基线均采自当前主干工作区（`2026-12-31`）源码与磁盘实测状态。
> 校验命令：`node "C:/Users/31973/.gemini/config/plugins/personal-skills/scripts/elemental-check.mjs" check . --require-all`

---

### G1: 核心护城河 ① — 同任务步数更少、更准、总花费更低的高命中 Harness（P0 最高优先）
- **Baseline**: `packages/bundle/web-app/avenlo.patch.yml` 已设 `super-agent` 为默认预设（`order: 0`）、启用 1M 窗口 `160K`/`128K` 压缩封顶、`PreCompactionCache` 前缀复用与 `auxiliary-model.sameProviderSiblings`（`candidates: []` 锁定）；默认空闲 `super-agent` 静态 Avenlo 工具已从 39/40 裁剪至 `29`（Windows）/ `30`（非 Windows）并接入 `preset-tool-scope` 门禁，Voice/Pet 静默回退主模型已清零；`scripts/eval-avenlo-cloud-10.ts`（10 题双臂真实云端任务基准 CLI）已就绪在盘，等待用户填入云端 API Key 实跑出数 (2026-12-31)
- **Target**: 持续保持零工具投毒/死按钮/幽灵工具诱导、静态裁剪并冻结会话期 `tools[]`（核心 ≤ 30 个保 KV-Cache）、后台任务 100% 收口至单一 `AuxiliaryModel` + 单一硬预算锁；运行 **10 题真实云端多模型复合任务基准（读码改码/排障/资料综合分析）** 对比原生 `deepseek-harness` 0.4 `standard`，达成平均完成步数下降 ≥ 25%、端到端总任务费用下降 ≥ 20%、一次成功率 ≥ 原生基线
- **Guardrail**: 严禁运行中动态改 `tools[]` 破坏 KV-Cache；不得靠截断关键证据牺牲任务准确率；`packages/core/*` 保持精准微创并全量登记台账
- **Verify**: `pnpm run typecheck && pnpm run lint && pnpm run verify-avenlo-invariants`
- **Non-goals**: 不追求 0-LLM 离线 mock 分数，也不靠强压单轮输出字数损害答案质量

### G2: 核心护城河 ② — 去 DeepSeek 单一绑定 + 真正懂你且跨模型延续的本地记忆与避坑技能卡（P0 最高优先）
- **Baseline**: 首启 `WelcomePage.tsx` 与 `ProviderOnboardingDialog`（`DeepSeekOnboardingDialog.tsx`）已改为 8 厂商中立排序且无 DeepSeek OAuth 死分支或默认偏向；`packages/avenlo/memory/src` AST 正则数已由 `789` 压降至 `427`（9 个核心启发式文件由 `465` 降至 `103`，`-77.8%`）；`apps/desktop/scripts/prepare-bundled-ocr.ts` 已钉死 `bge-small-zh-v1.5-int8.onnx`（`24,010,842` 字节 / `24.01 MB`，SHA-256 `15b717c3…19bcc`）与词表（`109,540` 字节）并通过中文推理探针；`scripts/eval-memory-live-zh.ts`（20 题真实中文多轮记忆 E2E 金标 CLI）已就绪在盘，等待用户云端 API Key 实跑验收 (2026-12-31)
- **Target**: 维持首启、主路由与辅助模型对 DeepSeek / OpenAI / Anthropic / Gemini / 阿里云百炼 / 智谱 / Ollama / OpenAI 兼容端点完全平权（切换任意模型记忆与技能卡 100% 本地无缝延续）；自然语言捕获与冲突裁决由便宜同族辅助模型承担并配轻量本地向量 + BM25F 混合召回；通过右侧会话汇总卡「记忆」入口与记忆簿弹窗透明展示并支持一键修改/撤销（零底栏重复胶囊）；在 **20 题真实云端中文多轮记忆 E2E 金标** 达成捕获召回率 ≥ 85%、误记率 ≤ 10%、墓碑复活率 = 0%
- **Guardrail**: 零明文 SHA-256 墓碑防复活、SQLite 单库事务原子性、完整演化撤销与跨模型本地主权 100% 保持；后台抽取受统一日预算硬顶保护且绝不静默回退主模型
- **Verify**: `pnpm exec vitest run --maxWorkers=1 packages/avenlo/memory packages/client/ui-avenlo-memory`
- **Non-goals**: 不继续维护 0-LLM 离线中文词表猜语义

### G3: 差异化思考辅助闭环 — 知识库默认真挂载 + Graph/Explain 开箱零暗坑（P1）
- **Baseline**: `packages/client/ui-avenlo-knowledge/src/client/KnowledgeCitationOverlay.tsx` 与 `CitationPreviewModal.tsx` 已实现跨任意主面板打开原文引用预览与一键「加入学习复习」；`apps/desktop/scripts/prepare-bundled-ocr.ts` 已钉死 CPU 离线 PP-OCRv5 模型与 `bge-small-zh-v1.5` 向量模型；回答级引用核验与 Graph/Explain 契约测试已落地在盘，待本轮串行全套复跑确认 (2026-12-31)
- **Target**: 知识库在默认桌面与 `web-app` 核心版保持开箱挂载（本地文档/代码/原生 PDF/Office、内置 CPU 离线扫描件 OCR 与中文向量模型全部可用、跳原页/原行、回答级引用核验闭合）；Graph 与 Explain 说明书/校验器/自修链路 100% 闭合，零静默死按钮
- **Guardrail**: 双层离线 iframe CSP 沙箱零降级；不引入外网 CDN；本地资料与索引 100% 留在用户本机
- **Verify**: `pnpm exec vitest run --maxWorkers=1 packages/avenlo/knowledge packages/avenlo/graph packages/avenlo/explain`
- **Non-goals**: 不在核心版内置重型外部多用户 RAGFlow 运维面板

### G4: 30 秒厂商中立首启与极简消费级自主前端（P1）
- **Baseline**: `apps/desktop/src/client/WelcomePage.tsx` 与 `DeepSeekOnboardingDialog.tsx` 已统一采用 8 厂商中立排序且移除死 OAuth/遥测调用；`SettingsRoot.tsx` 保持扁平独立顶层侧栏导航（不合并子标签，按用户要求直达语音通话/桌宠/电脑控制/记忆查找/知识库）；中文主界面工程黑话与 B 站残余控件已清理；Windows 折叠侧栏保留 56px 图标轨且 `z-index` 分层标准化；`README.md` 与 `README.en.md` 已实证同步 (2026-12-31)
- **Target**: 维持单一 30 秒厂商中立首启向导 + 单一凭据/辅助模型/日预算中心；扁平直达设置侧栏无二次合并标签、重复 `CustomEvent` 双写开关 = 0、首小时界面工程黑话 = 0、`README.md`/`README.en.md` 100% 实证同步；1440px 与 390px × 亮/暗双主题真实浏览器验收 0 阻断缺陷
- **Guardrail**: `packages/client/ui-primitives/*` 保持 0-diff；自主前端不破坏后端协议契约与 `doc-sync`
- **Verify**: `pnpm run typecheck && pnpm run lint && pnpm run doc-sync`
- **Non-goals**: 不为兼容旧 8 入口保留重复表单

### G5: 全能力开箱内置挂载 + 多端安全加固（桌宠/语音/看屏/QQ 全部内置、用户自主开关）（P1）
- **Baseline**: `packages/avenlo/pet/assets/dsh-pet/` 完整保留全部 115 个 `.webm` 动作；`packages/bundle/web-app/avenlo.patch.yml` 锁定 `enableControl: false`，Skydive 快路径已建立 `tryExecuteSkydiveFastToolAction` + `FastInputDispatcher.dispatchFast` 双层 fail-closed R2 拦截强制走 `confirmR2Action()`；`packages/avenlo/qq/src/napcat-digest.ts` 已钉扎经 GitHub API 实测验证的 `XingYunStar/NapCatQQ` `v4.18.42` 双包 SHA-256 并改用消费级中文错误提示，同时移除了 QQ `media-guard.ts` 中的 B 站/抖音 CDN 后缀 (2026-12-31)
- **Target**: 将桌宠 + 搭子（**100% 保留全部 115 个 `.webm` 动作，附清晰 CC BY-NC-SA 4.0 非商用声明**）、实时语音 + Skydive 看屏、QQ 手机跨端陪伴全部保留在默认桌面安装包与 `web-app` 默认挂载中，由用户在应用内自主开关；补齐经密码学核验的 `PINNED_NAPCAT_SHA256`（`v4.18.42`）表项并保持控屏 R2 强制确认（零绕过）与语音厂商中立
- **Guardrail**: 高危控屏默认关闭（`enableControl: false`）且 `confirmR2Action` 100% 强制；禁止在任何模块保留第三方视频平台反爬爬虫
- **Verify**: `pnpm run verify-avenlo-invariants && pnpm run constraints`
- **Non-goals**: 不为了压缩包体而拆走用户核心陪伴/桌宠/语音入口

### G6: 个性化学习助手与「学习 ↔ 记忆 ↔ 知识库」全学科闭环（P1）
- **Baseline**: 原生双学习预设 `study-scaffold`（引导伴学模式）与 `study-socratic`（苏格拉底模式）已注册并保留完整标准工具集，专用学习预设内已移除中文正则/学科门禁（非学习会话仍仅在显式复习指令下注入）；独立顶层侧栏「学习」工作台（`packages/client/ui-avenlo-memory/src/client/study/`）支持行内新增学习卡（`enqueueEscapeHatch`）、二次确认移除卡片（`prepareOwner`+`commitOwner`）、FSRS-6 复测、语音费曼直连 `avenloVoice`（不可用时透明回退 `study-socratic` 对话）、保留 `graphFilePath`/`nodeId` 并联动打开图谱标签页、全局 `KnowledgeCitationOverlay` 跨工作区保留 `workspaceId` 往返定位、记忆簿跳入学习域清空旧搜索词，以及 QQ 主人私聊 `/复习` 两轮微复测（`ownerAgentMode === 'off'` 下仍可路由至在线桌面会话，无桌面会话时回退无工具提示）；注：桌宠与 QQ 主动学习提醒当前为库原语，尚未接入自动定时调度器 (2026-12-31)
- **Target**: 保持 **学习 ↔ 记忆 ↔ 知识库** 三向实时闭环稳定：共享单一 `avenlo-core.sqlite`（4 类 FSRS-6 卡片与错因本）、原生双学习预设与会话标题学习徽章清晰可见、跨任意主面板打开原文（含 `workspaceId`）并一键加入复习、语音费曼/QQ 主人私聊两轮微复测安全接入、主动学习提醒按需接入调度器；满足 0 新增 LLM 模型工具、`oxlint` 0 错、对抗探针 0 复现与桌面 `1440×900` / 移动 `390×844` 亮暗双主题真机 `PASS`
- **Guardrail**: 严守 P1 静态 `tools[]` 冻结（0 新增模型工具）、P3/G2 零硬编码中文语义分类正则、三窗学习辅助预算单事务原子防透支、全出站脱敏阻断嵌套 JSON/引号键凭据、Explain 双层 iframe CSP 与 QQ 三层 `MemoryLens` 隐私隔离零降级、受保护区 0-diff 且 115 个桌宠 `.webm` 完整保留
- **Verify**: `pnpm run verify-avenlo-invariants && pnpm exec vitest run --maxWorkers=1 packages/avenlo/contracts packages/avenlo/memory/tests/durable-retry.spec.ts packages/avenlo/memory/tests/study-workbench-and-seams.spec.ts packages/avenlo/companion/tests/study-pedagogy-and-anchor.spec.ts packages/avenlo/graph/tests/memory-fsrs-projection.spec.ts packages/avenlo/voice/tests/study-feynman-bridge.spec.ts packages/avenlo/pet/tests/study-nudge.spec.ts packages/avenlo/qq/tests/study-micro-review.spec.ts packages/avenlo/qq/tests/qq-agent-bridge.spec.ts packages/client/ui-avenlo-memory/tests/study-workbench.client.spec.tsx packages/client/ui-avenlo-graph/tests/study-mastery-node.client.spec.tsx packages/client/ui-avenlo-knowledge/tests/deep-link-citation-preview.client.spec.tsx packages/client/ui-avenlo-explain/tests/study-escape-hatch-and-reaction.client.spec.tsx`（注：bash / pwsh 7+ 直接运行；Windows PowerShell 5.1 请将 `&&` 替换为 `;` 并在 `vitest` 前执行 `Remove-Item Env:CI -ErrorAction SilentlyContinue`）
- **Non-goals**: 不新建独立学习 SQLite 库，不引入重型人群级 DKT/BKT 推理服务，暂不启用默认无人值守的定时学习推送

### G7: 工程分发卫生 — 清除纯意外冗余与 `.blockmap` 增量自动更新（P2 卫生护栏，服务于 G1–G6）
- **Baseline**: `apps/desktop/scripts/prepare-bundled-ocr.ts` 已钉死 CPU PP-OCRv5 模型与 `bge-small-zh-v1.5` INT8 ONNX（`24,010,842` 字节）及词表（`109,540` 字节），`electron-builder-config.mjs` 已将全部独立子进程 Worker（`index-worker.js`、`local-pdf-ocr.mjs`、`local-onnx-embed-worker.mjs`、`dsh-avenlo-observation/lib/types/**/*` 及 `silk-wasm/lib/**/*.wasm`）加入 `asarUnpack` 并补齐 `app.asar.unpacked` 路径重写，`packages/avenlo/pet/assets/dsh-pet/` 完整保留 115 个 `.webm` 动作 (2026-12-31)
- **Target**: 在**完整保留全部核心功能、内置离线 CPU OCR、`bge-small-zh-v1.5` 本地向量模型与全部 115 个桌宠 `.webm` 动作**的前提下，清除纯意外构建冗余（源码目录、无用 GPU DLL、多余语言包），把全部 3 个独立子进程 Worker 加入 `asarUnpack`，并默认开启 GitHub Releases `.blockmap` 增量自动更新
- **Guardrail**: 打包与已安装实体冷启冒烟 100% 通过；绝不以牺牲任何产品功能换取包体数字
- **Verify**: `pnpm run verify-avenlo-invariants && pnpm run build`
- **Non-goals**: 不以包体大小限制核心功能与桌宠资源完整性
