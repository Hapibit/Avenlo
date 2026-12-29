---
description: "Avenlo 记忆簿与搭子工作台：涵盖记忆健康审计、FSRS 学习复习、个人待办、备份导入导出、首页摘要、全局紧急静默开关与检索设置。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-memory

[English](README.md) | 中文

## 概述

从左侧栏打开「搭子」即可查看首页摘要（`CompanionLifeHero`）、编辑人设与特质、管理个人待办（`PersonalTodos`）、查看记忆健康审计（`MemoryHealthPanel`）、发起 FSRS-6 学习复习（`StudyReviewModal`）、导入导出备份（`memory-export.ts`）或通过全局快捷键（`Ctrl/Cmd+Shift+M`）触发静默（`PanicSwitch`），均无需选定会话。会话头部「记忆簿」提供按范围搜索、更正、忘记、草稿审阅与历史记录，「设置 → 记忆」（`MemorySettingsPage`）管理检索模式与云端授权；搭子服务不可用时记忆仍独立可用。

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

在搭子概览展开**搭子日记**，点击**阅读全部日记**，或在写完日记后点击**查看日记**，可直达**生活 → 日记 · 复盘**。日记显示全文，按日记日期从新到旧排列，同日新写的排在前面。只改变阅读顺序，导出和存储保持原样。会话浮窗不读取私人日记。

从左侧「搭子」进入「生活」，默认显示最近 5 篇日记，搜索覆盖全部日记。「作息」先显示当前时段附近的 4 段安排，今天和明天可分别展开。「QQ 分身」将远程任务、主动联系和语音设置分组展开，动态与聊天记忆分别预览 3 条和 6 条。生活、作息和身体设置默认收起。「身体状态」显示心情、身体感受和操作，递质、激素等指标在“查看详细指标”中展开；周期按角色需要配置，未设置不生成阶段。首页和身体页使用同一套彩色指标条，保留数值，储备偏低时切换为橙色或红色。当前活动用文字和高亮线标识。单篇日记直接显示完整日期、心情和正文。点击搜索图标筛选，点击「写日记或复盘」选择日期、让搭子写或自己写。添加承诺时才展开表单。作息页按本地时间标出今天正在进行的活动。`CompanionLifestyle`只保存tab/day/month/revision，用官方`avenlolifestyle` Resource读取同一Host；写入经已有Remote返回同一Store。换月、离开或卸载取消无限流，跨日更新默认日期与当前月份，手动浏览的历史月份保留。

读取和直接编辑不要求Session。存在生成回调时，按钮使用用户已选定的原主会话和其逻辑模型；未选定时只禁用生成，不影响全局编辑。入队仅显示“已排队”，工具实际保存后由资源流显示产物；已有复盘、日程和作息的生成替换含义在界面说明。无生成回调时完全隐藏按钮和会话提示。界面采用DSH令牌与原生Menu的简洁设置页样式，不另建browser Store或模型。

口吻试说绑定点击时选中的主会话。`enqueueStyleTrial` 使用该会话的模型和已保存人设，临时回复直接显示在设置卡片中。生活内容生成继续沿用原会话队列和任务授权。

主面板通过已认证owner RPC管理，不需要Agent。普通记忆直接保存，敏感或受控变更展示Host生成的精确预览，只提交一次性计划ID。保存人设展示新旧值，Store锁内重验原基础设定。成功、取消、失败分别反馈，不发送模型prompt或增加模型调用。会话快捷入口保留原Agent查找与官方问答路径。

**记忆簿**把正文、类别和使用范围放在一起。领域、类别、范围和主题可以在**筛选**中展开。右栏浮窗中可展开当前记忆模式和待确认内容；顶部徽标统计缓冲的对话线索与待确认的草稿之和，浮窗在已保存记忆数量旁分别列出两者，因此线索数量在达到合并提示阈值之前仍然可见，并指向完整工作台中的合并操作。点加号直接聚焦新增正文。每条记忆可直接更正和查看详情，置顶、升格和忘记收进更多菜单，升格和忘记保留确认步骤。健康状态正常时可展开指标和主题目录，有问题时默认展开。没有近期记录时隐藏空区。

现状、历史、演化分别分页，每页最多20条，各自夹到自身页数；切换历史页不改变现状页。草稿每页8条，近期沿用 Host 界限。操作失败保留原显示并给出可重试错误；谨慎写入明确反馈已留草稿。成长与谨慎总开关只归用户入口，不暴露为模型工具。

### 健康审计、学习复习、迁移备份与全局控制

- **`CompanionLifeHero`** 优先显示搭子和互动按钮。「搭子日记」和「今日日程」默认收起。日程展开后逐行列出时段并高亮当前活动。主人页可静音展示已启用的主桌宠当前确认的 WebM 待机形象。素材缺失、格式不支持或编码后超过 4 MiB 时用文字布局。「搭子设置」集中管理人设、表达与成长，返回概览时保留草稿。每次只展开一组详情。展开「状态与成长」查看体征和里程碑，展开「近况与学习」处理约定或继续学习。「陪伴偏好」保留四档相处氛围、与讲解卡片同步的教学风格、主动陪伴、语音和自动日记开关。
- **记忆** 在空库时优先提供手动记下和导入备份。整页有一条待确认更新时显示全文，多条时先显示数量。演化次数显示在记忆整理日志旁。前瞻提醒在列表下方按需展开。「历史与演化」显示从记忆页沿用的来源、类型、领域、场景和范围筛选，可一键清空。「本机索引」只标识索引类型。搭子基础人设中的模板、人设卡导入导出与基准操作按需展开。
- **`MemoryHealthPanel`** 在已有记录或筛选时显示于搜索与筛选下方，分段圆环内只显示一次健康百分比，需留意或整理时显示提示。展开后可查看指标、重复聚类及幂等合并草稿暂存（`onStageHygiene`）、同槽/极性冲突的保留新值处理、抗腐化候选、第三层主题筛选桶，以及低可靠度程序性记忆（`flakyProcedures`）的一键复核入口。
- **`StudyReviewModal`**：FSRS-6 主动回忆自测弹窗，逐条展示待复习学习条目，先隐藏答案待主动揭晓后再记录 4 档评分（`1` Again、`2` Hard、`3` Good、`4` Easy）并提示掌握晋升。
- **`PersonalTodos`**：与桌宠 Host（`avenloPetTodos`）共享同一数据源的个人待办面板（遵循 `TODO_TEXT_MAX` 长度限制），支持新建、到期时间与逾期标签、基于乐观锁版本的行内编辑、完成勾选及确认删除。
- **迁移与导出（`memory-export.ts`、`companion-card.ts`、`companion-diary-export.ts`）**：纯前端长期记忆 Markdown 与 schema-v2 JSON 备份导入导出（`exportMemoriesToJson` 导出确定性 schema-v2 JSON 并保留 `domain`、`kind`、`topic`、`tags`、`pinned` 等丰富元数据以供迁移与无损往返解析，`parseMemoryBackupJson` 向下兼容 schema-v1；受 `4 MiB` / `2,000` 条 / 单条 `4096` UTF-8 字节上限保护；界面导入备份经 `deduplicateImportedMemories` 去重，并通过 `resolveImportedMemoryScope` 严格执行 `workspace` 与 `session` 范围 fail-closed 校验——无绑定目标时不静默升格为 `global`——最终经 `remember` 提交 `body`、`category` 与 `scopeKind`）、可分享搭子人设卡（`.avenlo-companion.json`，`64 KB` 上限，仅含身份与 `CompanionStyle`，严格排除私人记忆、心情、生理与日记），以及搭子日记/复盘/约定/里程碑 Markdown 手账导出（`exportCompanionJournalToMarkdown`）。
- **`PanicSwitch`**：绑定全局快捷键 `Ctrl/Cmd+Shift+M` 与 `PANIC_TOGGLE_EVENT = 'avenlo:panic-toggle'` 的全局静默协调器（`createPanicController`，已从侧栏底栏隐藏以保持导航整洁），联动搭子静默、挂断实时通话、全局撤销电脑观察授权与桌宠瞬态隐藏（`PANIC_HIDE_PET_EVENT = 'avenlo:panic-hide-pet'`，不改写 `pet.json` 持久开关），失败时展示可重试持久告警。
- **`MemorySettingsPage`** 将本机索引或向量服务与对话模型辅助分开设置。选择远程向量服务时显示授权范围，标题标记未保存的改动。记忆管理提供复制目录和备份说明。开启模型辅助时，云端对话模型可能接收检索词和记忆片段。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

生活草稿跨顶层页签切换及owner资源临时loading保留。生活页签失活时释放读取流，已挂载编辑器保留输入。日程编辑先调用owner `readDayPlan`再打开，保存携带实际读取的完整基线；日记编辑携带原正文、日期和心情。冲突保留草稿。重要度成功保存只清除该次提交的草稿，期间新输入继续保留。

生活面板仅在对应页签显示，隐藏规则覆盖父容器布局。亲密度保持原生0至400滑条与键盘操作，名称和数值分列，细轨道显示当前比例，44px操作区域适配窄屏并呈现焦点与禁用状态。

client/mount.ts通过原Remote登记官方sidebar.panellist/main入口与有限avenloowner/avenlomemory资源。可选的搭子Remote缺失时，记忆页面仍然可用。全局主面板不使用SessionProvider、不伪造会话身份。管理可读权限不改变模型使用范围：「全部」展示用户库，记录仍保留global/workspace/session范围。主面板新增默认global，选择具体较窄目标沿用会话快捷入口。卸载撤回登记，部分挂载失败回滚。

CompanionSettings移植home@1.3.4 PersonaTab与PersonaEvoCard的可编辑草稿、保存/取消和逐条增改/置顶/启停/删除；全局记忆流程参考SafetyTab memories及LearnTab操作。仅复用UI流程，[MIT归属](THIRD_PARTY_NOTICES.md)保留，排除home API、私有生成与整库文本覆盖。用户回调复用原Store，不成为模型工具。人设/成长草稿及CAS基线归MemoryEntry，切页和资源loading不丢输入；词表只在确认/保存时解析。

桌面各页共用紧凑的二级导航。「导出」可选择供阅读的 Markdown 文档或可重新导入的 JSON 备份。「同步本地变更」会先预览修改，确认后再同步。个人待办把内容、截止时间和提交按钮放在同一条录入栏中。

HomeCard/HomeField沿用原件Card/Field层级，设置页正文宽度最多960px，采用14px圆角、统一内边距及字号层级。页头在滚动时保留导航，名字/设定、口吻档位和生活表单按实际容器宽度切换列数，保存行与字段分组对齐。名字人设默认可编辑，表达区保留独立保存入口。共享DSH控件提供焦点和错误语义，HomeTabs支持方向键/Home/End。

CompanionSummary移植固定dsh-dafeiyu-home@1.3.4 client.js的MoodCard.bar百分比行与BodyTab.vBar状态分组，[MIT归属](THIRD_PARTY_NOTICES.md)保留。原渲染器和颜色换成DSH官方Button、Checkbox、SegmentedTabs、Tag与导航图标。饥饿/口渴/困倦使用既有Host已结算快照，旧响应明确提示未读取；不复制home HTTP API、关键词、周期、激素或私有模型。globalCurrent读取同一Store，仅绑定根会话的视图提供已有写操作。

MemoryEntry 使用框架提供的 resource/locale hooks 和普通回调。更正输入按记录ID归属当前Session入口，切页签/分页、刷新或关闭后重开仍保留；Host成功提交或用户取消编辑才清除，失败/取消保存则保留。正文或到期基线已变时阻止旧输入覆盖，须取消后重新编辑；旧草稿不套用到新版本ID。用户开关与问答暂隐分开，迟到结果不能重开用户已关闭的面板。编辑草稿及页签/分页/反馈仅为本地交互状态，共享事实始终来自 Host resource；组件没有 fetch、订阅、数据库或第二真源。卸载取消操作和读取，Escape 关闭并回焦触发按钮；所有文案走既有中英语典，样式使用官方主题变量。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Host记忆](../../avenlo/memory/README.zh.md)拥有范围、到期、演化、检索和忘记。
- [Host搭子](../../avenlo/companion/README.zh.md)拥有全局人设/心情与会话姿态。
- [Slots](../../../docs/subsystems/slots.zh.md)与[Client resources](../../../docs/subsystems/client-resources.zh.md)定义扩展机制。

-----

<a id="model-experience"></a>
## 模型体验

### 人类记忆簿

#### 模型看到什么

`conversation.session.header.utilities` 入口不增模型工具、section 或 runtime-context；模型可见事实和状态保持原 Host 拥有者。

#### Token 影响

打开、编辑和浏览调用原 Host Remote，不增加模型调用。可选确认保留官方问答路径。

#### KV Cache 影响

界面与本地编辑草稿不进入模型请求；后续 Host 投影和检索沿用各自策略。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 记忆的有限resource仍需重开或刷新；“她”页签订阅同一Host的提交，换月和卸载撤回流。跨进程热更新未提供，不擦除历史Session或已发送的远端上下文。
- 语音、图、观察及桌宠UI归属各自独立包（`MemorySettingsPage` 仅负责记忆检索模式与云端授权配置）。全局管理可保留原范围或确认升为global，选择另一个具体工作区/会话仍走上下文快捷入口。
- 组件/resource/Host 测试不同于真实浏览器、设备和安装包验收。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
