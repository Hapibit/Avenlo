# Learning Harness Agent：问题、方案与源码证据

调研日期：2026-11-09。状态：研究建议，未实施；版本及 Star 等会变化，以再次核验为准。

**阅读入口**：插件完整架构及实际调用链见第14节；共享上下文的接线建议见第12节；可调口吻的实现见第13节。前面的候选与阶段结论保留用于追溯，后续源码补充以对应专项章节为准。

## 1. 已确认的目标

- 以用户自主探索、理解和实践为主，不把产品变成强制课程；保留通用 Agent 能力，也支持用户自己动手。
- 沿用 DSH 原生对话、Composer、Session 和 Agent Loop；图在右侧与对话共存。桌宠是共用同一搭子的交互入口，不另造第二个聊天系统。
- 用户决定搭子的名称、人格、声音、2D 形象、相处方式和是否成长。大肥鱼是重要人格与情绪价值参考，不能把它固定成所有用户必须接受的人格。
- **会话级知识库的含义：用户在当前会话对话框中选择一份已有知识库，用于当前会话。**知识库可以被多个会话各自选择；不意味着必须为每个会话新建或复制知识库，也不是全局自动向所有会话注入。
- **实时语音通话绑定具体会话。**通话中的工作请求和结果归属于该会话；同时可以存在其他主会话与子 Agent。切换界面、切换通话所关联会话时的具体交互和后台任务行为仍需设计，不能凭绑定关系假定已经实现。
- 面向目标 DSH `0.2.1-rc.5` 研究；最终通过 Electron 打包，插件与资源如何纳入发行包需要验证。`dsh-livevoice` 是指定语音候选；`PC2005-cloud/dsh-pet` 暂定为 2D 桌宠改造候选，未授权本轮安装或改造。

## 2. 先看版本与证据边界

| 对象 | 已核实 | 不能推断为 |
|---|---|---|
| 目标 DSH rc.5 | 官方源码有实验性 Agent Teams、工具及持久会话方案。 | 当前产品已经启用或完成测试。 |
| 当前项目 | [learning-profile.ts](D:/project/learning-harness-agent/code/harness-plugin/src/profile/learning-profile.ts:30) 写明内核 `0.1.7-rc.2`、`subagents: false`；[启动代码](D:/project/learning-harness-agent/code/harness-plugin/src/profile/start-learning-host.ts:37) 检查该策略。 | 已运行 rc.5 Agent Teams。 |
| 现有项目能力 | 有资料选择、记忆/SOUL 注入、语音交接、React Flow 图等源码。 | 已满足未来产品全部需求、真实设备和联网模型已经验收。 |
| 插件项目 | 可以从固定版本源码和清单判断实现及声明。 | 声明兼容等于在 rc.5 实际安装和运行成功。 |

本研究只读检查源码和公开资料，未安装插件、启动服务、执行项目代码、调用真实模型或改动仓库。桌面这份报告是本轮唯一交付文件。

## 3. 整体工作方式建议

```text
用户文字 / 实时语音 / 桌宠动作
              ↓ 绑定用户选择的主会话
         DSH 主 Agent / 官方 Agent Loop
         ├─ 可选：派 DSH 子 Agent 分工
         ├─ 当前会话选中的知识库及授权
         ├─ 获准的人格、记忆、项目上下文
         ├─ 图资产与当前图选区
         └─ 受控工作区与实践工具
              ↓
      主会话回复 / 语音 / 桌宠 / 右侧图
```

一个主会话可有多个内部子 Agent 会话；用户也可新建多个主会话。各入口需要明确关联会话和搭子，不能凭“共用”默认读取全部私人数据。实时语音可能有单独的模型上下文：统一入口和授权不意味着不同模型共享同一份物理上下文。

**取舍**：优先使用 DSH 已有会话、Team、工具和界面扩展，围绕人格、记忆、语音、图与教学实践补适配；先不预设重写 Agent Loop、另造任务调度器或接入整套 Super Agent。若现有接口实测不足，再提出最小内核修改。理由见下列逐项证据。

## 4. P0：先解决主链

### 4.1 主 Agent 如何管理子 Agent

**问题**：大任务需要主 Agent 分配工作、接收结果，但产品不能因多 Agent 出现多个互不相干的搭子，或绕过用户权限。

**已实现证据**：DSH rc.5 [Agent Teams 官方说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/experimental/agent-team/README.zh.md) 和[工具源码](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/experimental/tool-agent-team/src/index.ts)已有 `spawn_teammate`、消息、成员状态、等待、中断和共享任务板；依赖持久会话存储，属于实验性能力。只有 Lead 能创建和中断成员。

**建议**：目标 rc.5 工程优先启用并验证官方 Team，主 Agent 按需派助手，不给每个问题强行多 Agent。子 Agent 返回结果、来源和失败信息，主 Agent 整合后与用户交互。产品按任务限制子 Agent 可用工具和数据。

**必须补的边界**：成员共享工作目录，`writeScopes` 是提醒而非锁或权限；中断不自动释放任务 owner；没有内建独立 worktree、跨进程协调和发送重试保障。官方文档还提示 Team 的成员/任务视图会向已连接浏览器广播，须检查并解决会话隐私边界。上述是官方已记录限制，非本轮运行测试。

### 4.2 怎样共享上下文

**证据**：官方 Team 的 `fresh` 子 Agent 不继承主对话；`fork` 只获得创建时已完成对话轮次，后续不会自动变成同一份上下文。[官方实现说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/experimental/agent-team/README.zh.md)；[fresh provider](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/subagent/subagent-spawn-in-process/src/index.ts)。

**建议**：产品在派任务时构造最小任务上下文：主会话 ID、当前用户目标、所选知识库 ID/版本和检索权限、相关图 ID/版本/选区、可访问项目范围、用户指定的实践方式。必要时以消息同步后续变化；子 Agent 返回结果引用和处理版本。语音、桌宠和图引用同一套受控事实，但只取各自获准需要的部分。

**理由**：既能让协作成员知道用户当前关注什么，也避免 fork 快照被误以为是实时同步，或把其他会话资料全部送给子 Agent。资料撤销、切换和运行中的任务冲突需要验证，不能仅靠提示词处理。

#### 共享如何实际接线（2026-11-09 只读源码研究）

共用的是数据归属与受控读取接口，而非强制让每个模型持有完整相同上下文。使用已绑定的 `session_id` 定位 DSH 官方 Session；人格与长期记忆按用户授权范围由统一入口读取；会话知识库选择按该 Session 读取；图选区、当前任务、项目版本按当前请求读取。下述名称是建议的能力接口，不是声称代码已经存在：

```text
语音（已绑定 session_id）──┐
桌宠（绑定的会话入口）─────┼──→ 主进程上下文/记忆适配接口 ─→ DSH 主 Agent
对话 / 图选区 ─────────────┘        │                    └→ 按需调用子 Agent
                              ├─ Session 对话与任务
                              ├─ 当前选库与来源权限
                              ├─ 人格及三类获准记忆
                              └─ 当前图、项目和权限
```

1. **语音如何读**：`dsh-livevoice` 的 [controller](https://github.com/aa2246740/dsh-livevoice/blob/66a83058cb449ef15608573ca48eddbafb84f57c/src/controller.ts)在启动时依据 Session 找到 Agent，但实时语音模型还有独立上下文。改造建议：启动时从绑定 Session 的适配接口读取获准的人格、少量相关记忆和必要的会话状态，传入实时语音初始化；后续变化按需发送有版本的更新，不要每句话都重新总结或调一次模型。现有协议有 session context 更新类型，但服务端对更新、撤回和替换的行为尚未验证；撤权后不能假设已经发出的内容可从模型上下文中删除，必要时重建实时会话。
2. **语音如何写**：当前插件用 [`conversation.ts`](https://github.com/aa2246740/dsh-livevoice/blob/66a83058cb449ef15608573ca48eddbafb84f57c/src/conversation.ts)把部分最终转写作为 `command/run`、`command/done` 展示事件，而本项目 [用户记忆采集](D:/project/learning-harness-agent/code/harness-plugin/src/tools/register-workspace-context-tools.ts:23)监听 `user/message`。需要桥接最终语音事件与受控记忆/对话入口，保留来源、说话人、会话和事件 ID；增量转写不应重复变成长期记忆，任务交接与语音转写也要去重。具体如何使用 DSH 合法消息入口，须结合目标版本事件契约验证，不能直接伪造事件。
3. **桌宠如何共享**：`dsh-pet` 的 [chat.ts](https://github.com/PC2005-cloud/dsh-pet/blob/c25386848f70f6e40902e4376f6e7b1e196bc326/dsh-pet/src/host/chat.ts)和[聊天记忆](https://github.com/PC2005-cloud/dsh-pet/blob/c25386848f70f6e40902e4376f6e7b1e196bc326/dsh-pet/src/host/plugin/chat-memory.ts)自行调用 LLM、维护宠物历史。改造时保留形象、动作和菜单；用户从宠物发起的聊天送到所绑定主 Session，回复再显示为气泡/动作。自动碎碎念是主动事件，不冒充用户发送的消息；是否保留、记忆及调用频率由用户设置。
4. **子 Agent 如何拿**：优先由主 Agent 按任务派发当前目标、Session、所选库及版本、必要图选区、项目权限和获准的相关记忆。DSH fresh 无父历史，fork 仅取已完成轮次快照；如使用 fork，还须防止继承不再获准的历史。任务中发生改选或撤权时需再校验，无法从已经发送的模型上下文中保证撤回；应停止相关使用并按实际能力重建上下文。子 Agent 将有来源的结果交回原会话，不擅自改变人格或记忆。
5. **AI 人格和记忆如何共用**：用户、AI 自身、共同经历分开存放并标识来源/范围；人格基础配置和可选成长记录单独版本化。主 Agent、语音与宠物从同一受控入口按需读取，写入先校验来源与用户选择，处理更新/删除和旧结果冲突。允许用户选择自动成长，不强制每次确认。资料派生的记忆保留原知识库权限，不因为写入长期记忆而自动对全部会话开放。

上述接法是面向 rc.5 的产品改造建议。本仓库当前 `0.1.7-rc.2` 且关闭子 Agent；这里的接口尚未在目标 rc.5、实时语音服务或 Electron 中运行验证。

### 4.3 通用能力、学习方式与核心代码

**证据**：[会话路线代码](D:/project/learning-harness-agent/code/learning-core/src/learning_core/modules/conversation_route.py:14)已有会话路由记录；[项目工具](D:/project/learning-harness-agent/code/harness-plugin/src/tools/register-project-tools.ts:18)要求外围脚手架、核心 TODO；[项目工作区适配](D:/project/learning-harness-agent/code/harness-plugin/src/adapters/project-workspace.ts:147)检查路径、已有文件和预授权，已有文件不能静默自动覆盖。

**建议**：保留用户在自然对话中自由切换的权利：普通交流和通用委托照常处理；用户选择实践时，再按约定划分“用户写什么、AI 可做什么”。工具层负责实际文件和命令边界，派给子 Agent 时沿用不超过主任务的权限。用户明确请求进一步帮助时可以调整。

**为什么仍有问题**：现有文件授权和新建限制是代码检查；“哪些语义算核心”目前还有模型指导成分，不能声称已被完美硬性识别。聊天输出、终端、文件工具及未来 UI 控制都要纳入核查，不能只管一个写文件接口。

### 4.4 会话里选择一份知识库

**证据**：当前项目已有 [KnowledgePicker](D:/project/learning-harness-agent/code/desktop/src/renderer/features/workspace/knowledge-picker.tsx:9)，[会话界面](D:/project/learning-harness-agent/code/desktop/src/renderer/features/tutor/tutor-view.tsx:202)提供 Composer 挂载位，[讨论界面](D:/project/learning-harness-agent/code/desktop/src/renderer/features/workspace/discussion-view.tsx:163)也接入了选择器，但 `topic` 类型入口隐藏它。核心[选择记录](D:/project/learning-harness-agent/code/learning-core/src/learning_core/modules/knowledge/conversation_selection.py:31)按 Session 关联，包含选择版本检查；[检索工具](D:/project/learning-harness-agent/code/harness-plugin/src/tools/register-workspace-context-tools.ts:84)只检索本轮选择且获准的 Library，空选择不检索。现有控件支持选一份或多份，用户要求的选择一份是它能表达的情况。此为当前项目源码实现证据，不是 rc.5 原生界面已自带相同入口的证明。

**建议**：用户在主会话输入区域选择一份已有知识库，界面显示当前选择并允许切换/清除；选择绑定会话，发送时固定所选库和版本；检索结果保留可回原文的来源。主 Agent 可按需使用，派子 Agent 时只传当前授权的库和任务所需材料。另一个会话需要使用时由用户在那个会话选择。

**待验证**：新会话、切换、真实重启恢复、库更新/移除、运行中切换、空库、子 Agent 并发与撤销。源码有持久记录，但本轮未做真实重启验收；当前实现还限制选中来源总数，`topic` 入口暂不显示选择器。选择库是访问范围，不代表每次问题都强制检索，也不自动发送整个库到模型。

**rc.5 的具体界面挂载点**：[官方 Composer Slot 定义](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/client/ui-conversation/src/client/contract/slots.ts#L254-L273)已有 `conversation.input.left` 和 `conversation.input.right`，是会话范围的列表扩展位，适合加入选择库按钮；`conversation.input.attachments` 是单占位，不建议为了选择库替换官方附件区域。这是源码契约，目标工程仍需实际验证插件是否能加载和显示。

### 4.5 实时语音与同一个主搭子

**证据**：[`dsh-livevoice` controller](https://github.com/aa2246740/dsh-livevoice/blob/66a83058cb449ef15608573ca48eddbafb84f57c/src/controller.ts)用 `sessionId` 找当前 Agent，工作交接走 `steer/followup`；[package.json](https://github.com/aa2246740/dsh-livevoice/blob/66a83058cb449ef15608573ca48eddbafb84f57c/package.json)声明 DSH `>=0.2.1-rc.1 <0.2.2`，只是版本声明。当前项目也有 [native-session-router.ts](D:/project/learning-harness-agent/code/harness-plugin/src/adapters/native-session-router.ts:75) 的同 Loop 推理交接源码。

**建议**：保留实时通话入口；通话绑定具体主 Session，工作请求进入该 Session 并交给主 Agent，主 Agent 可继续调子 Agent，结果归回原会话，并按通话状态决定是否语音播报。让实时语音在用户授权范围内取得当前人格、必要记忆与任务状态，不能把完整长历史无条件反复复制。明确打断、通话结束、会话切换、任务仍运行及费用可见的行为。

**未验证**：指定插件在 rc.5 的真实安装/音频/声线、人格记忆同步、连续通话与子 Agent 联合链路。源代码不能证明指定“大肥鱼”音色可直接使用；插件包中未见明确 LICENSE 字段，分发前须查明许可证及声音素材授权。

### 4.6 图与同一会话联动

**证据**：当前项目依赖 [`@xyflow/react`](D:/project/learning-harness-agent/code/desktop/package.json:20)，[图组件](D:/project/learning-harness-agent/code/desktop/src/renderer/features/workspace/diagram-view.tsx:3)使用 React Flow；[图发布工具](D:/project/learning-harness-agent/code/harness-plugin/src/tools/register-discussion-teaching.ts:62)声明图 ID、版本、节点、边和引用；[节点追问](D:/project/learning-harness-agent/code/desktop/src/renderer/features/workspace/use-discussion-diagrams.ts:31)当前将图和节点名称拼成问题追加到草稿。

**建议**：保留右侧图和原对话，采用结构化图资产（图 ID、类型、版本、节点、边、来源）与渲染分离；把用户选中节点/边/区域及当前图版本作为当前主 Session 的上下文，AI 自主决定解释或继续工作。复杂图按需核实来源、版本、层次和关系，不能把模型示意直接标成已核验。

**待验证/改造**：边和多选区域、分层展开、用户与 AI 编辑冲突、撤销、图数据过期后如何更新。当前“追加节点文本”不是完整结构化选区联动证据。

**rc.5 的具体界面挂载点**：[右侧栏 Slot 定义](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/client/ui-sidebar-right/src/client/contract/slots.ts#L49-L61)已有会话范围的 `sidebar.right.pane.tab`；可先研究通过插件注册图标签和正文。它提供显示位置，不自动提供图资产持久化、校验或编辑合并。

## 5. P1：人格、记忆与桌宠

### 5.1 大肥鱼的人格要参考什么

用户后来提供 npm 包名 `dsh-dafeiyu-home`。核对 npm 发布元数据，版本 `1.3.4` 的 `repository` 和 `homepage` 正是用户之前提供的 `https://github.com/your-name/dsh-dafeiyu-plugin`；该 GitHub 地址访问为 404，无法据此读取 Git 仓库或核对 Stars。**包名、QQ 功能与之前地址高度对应，已将它作为重点人格参考；是否就是用户过去使用的那一份仍由用户确认。**本次只读取公开 npm 包的文件，没有安装、执行插件或访问 QQ。

**直接核对 `dsh-dafeiyu-home@1.3.4` 发布包**：

| 能力 | 包内源码实际看到什么 | 对本产品的启发/限制 |
|---|---|---|
| 人格 | [`lib/persona.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/persona.mjs) 将可配置名字、人设、互动场景及心情等组装成回复上下文；源码包含对不同对象使用不同人设的分支。 | 参考场景化表达和角色配置；具体称呼、风格必须由用户选择，不能将其内置的固定性格设为所有人的默认。 |
| 人格成长 | [`lib/persona-evolve.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/persona-evolve.mjs)把成长条目作为原始人格之外的附加项，支持置顶、编辑、禁用、删除；代码包含调用模型总结并新增条目。 | 可参考“基础人格不被直接覆盖 + 成长记录可管理”；成长是否开启、何时变更仍由用户控制。自动总结会产生额外调用，不承诺零成本。 |
| 记忆 | [`lib/memory.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/memory.mjs)有按关键词查本地旧对话和按日摘要；[`lib/engine.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/engine.mjs)在回复组装时读取相关内容。 | 可借鉴话题衔接，但现有检索不能直接等同于已完成用户记忆、AI经历和共同经历的三类治理；本轮未完整审完全部记忆模块。 |
| 情绪与主动 | `engine.mjs` 组合心情、日记和约定；[`lib/push.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/push.mjs)包含间隔、时段和主动搭话逻辑。 | 适合研究怎样在合适时机“撩一下”；需要让用户控制频率、静默和适用场景，避免另开独立搭子。 |
| 模型与会话 | [`lib/llm.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/llm.mjs)直接调用 `ctx.llm.stream`；`engine.mjs` 还有个别回复检查后的再次生成分支。 | 直接调用 DSH 的模型服务不等于复用当前主 Agent Loop 或共享主会话；若采用，要改造为统一会话/记忆，同时评估额外调用和成本。 |

[包清单](https://unpkg.com/dsh-dafeiyu-home@1.3.4/package.json)声明 MIT、Node `>=22` 和 DSH bundle，但没有 `engines.dsh` 或 `peerDependencies`；包内 README 称基于 `0.2.1-rc.3` 验证。**rc.5 兼容与真实运行未验证**。清单包含 `sherpa-onnx-node` 等依赖，打包和模型资源成本需单独评估；GitHub 不可访问时无法核对 Stars/Forks。

以下其他同名项目继续保留为对照，不冒充用户已选：

| 候选 | 可参考的内容 | 范围和限制 |
|---|---|---|
| [whyever77/dafeiyu-astrbot](https://github.com/whyever77/dafeiyu-astrbot) | QQ 陪伴、自然聊天、记忆、主动交流；其[人格文件](https://github.com/whyever77/dafeiyu-astrbot/blob/main/persona/%E5%A4%A7%E8%82%A5%E9%B1%BC-%E4%BA%BA%E6%A0%BC.md)展示场景化表达、关系边界和对记忆的使用。 | AstrBot 生态，不是 DSH rc.5 原生插件；源码人格文件属于角色文本，真实执行由平台和各插件共同决定。仓库页面查询约 782 Stars/51 Forks，数字会变；项目 MIT 不代表所有素材和外部服务授权。 |
| [aureth-labs/dsh-aurabot-qq](https://github.com/aureth-labs/dsh-aurabot-qq) | DSH 的 QQ 交互、角色、记忆及模块化思路。 | [package.json](https://github.com/aureth-labs/dsh-aurabot-qq/blob/main/package.json)声明 MIT、Node 要求；未提供明确 rc.5 实测证据。QQ 仅作为研究人格与互动的参考，非本产品已确定接入。 |
| [wz20/dsh-dafeiyu-dot](https://github.com/wz20/dsh-dafeiyu-dot) | DSH 的人格、记忆宫殿、QQ 和语音互动；[记忆设计](https://github.com/wz20/dsh-dafeiyu-dot/blob/main/docs/memory.md)对来源、共同经历确认、纠错、遗忘和对象隔离有具体规则。 | 作者说明的验证基线是 rc.3，不能当作 rc.5 实测；其检索是确定性的关键词/别名匹配，不能说已经具备完整语义理解。 |
| [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet) | 暂定 2D 桌宠的动画、动作、自定义形象；[人格组装](https://github.com/PC2005-cloud/dsh-pet/blob/c25386848f70f6e40902e4376f6e7b1e196bc326/dsh-pet/src/host/persona.ts)区分实例配置与默认值。 | 它是桌宠候选，不证明就是用户提到的 QQ 项目。[聊天源码](https://github.com/PC2005-cloud/dsh-pet/blob/c25386848f70f6e40902e4376f6e7b1e196bc326/dsh-pet/src/host/chat.ts)自行调用模型并组织历史，需要改造才能与主搭子共享。 |

**建议**：人格应有用户可配置的身份、表达习惯、相处方式、行为边界和可选成长机制；聊天、语音、桌宠读取同一个当前人格版本。自然回应可以借鉴大肥鱼，但不要固定要求所有用户被叫同一种称呼，也不要虚构共同经历。人格内容可以作为模型输入的一部分，记忆保存、成长、权限、主动触发和动作应有实际代码与状态，而不是只塞一段提示词。

**待验证**：用户具体指哪一个 QQ 插件；角色文本、形象、声音及第三方依赖的各自许可；成长的确认方式和是否允许自动改变人格由用户选择。

### 5.2 三类记忆与现成方案

用户记忆、AI 自身人格与经历、双方共同经历分开记录，并记录来源、时间、可用范围和修订；人格可变不等于模型能自行修改用户授权。用户应能查看、更正、删除和决定哪些可以跨会话使用。

**进一步核对 `dsh-dafeiyu-home@1.3.4`：**

| 记忆内容 | 源码证据 | 对我们的判断 |
|---|---|---|
| 用户事实与偏好 | [`learn.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/learn.mjs) 的 `learnFromRows` 调模型提取人物、喜好、近况等事实；`addFact/updateFact/removeFact` 维护记录。 | 确实有用户记忆，不只是 AI 自身记忆；提取结果来自模型，仍可能有误，保存、纠正和费用需用户可见。 |
| AI 的经历和共同互动 | [`memory-card.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/sc/memory-card.mjs) 定义了QQ、B站、pet等来源、时间、人物、互动及衰减，包含首次相遇等函数；第14节补查发现当前包装入口主要接QQ，部分底层能力未接通。 | 可以参考数据组织，不能因底层支持就声称全部来源和管理功能已经运行；不把推断或角色虚构当已发生事实。 |
| 人格及成长 | [`persona-evolve.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/persona-evolve.mjs) 把成长条目附加在原始人格之外，并提供编辑、启停和删除函数。 | 参考“原始设定 + 可审查的成长记录”；是否成长、允许自动发布的范围由用户控制。 |
| 同会话历史 | [`memory.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/memory.mjs) 的 `searchRelated` 按 `conversation` 过滤，再做关键词匹配；定义了按会话/日期读写摘要的函数，但当前已查入口没有自动写摘要的调用。 | 这是历史召回，不是通用语义搜索；不能把摘要函数存在当作自动整理已接通。 |

**重要范围差异**：上述两个记忆模块不能一概而论。`memory.mjs` 的 `searchRelated` 限定当前 `conversation`；但 `learn.mjs` 的 `factsBlock` 将本会话事实放前面后，会继续选其他会话事实，而 `engine.mjs` 会调用该函数组装回复。静态源码说明有跨会话事实进入生成上下文的可能，是否在特定配置下实际发生或泄露，需要真实测试；不能宣称该插件所有记忆均严格会话隔离。记忆卡的 QQ→B站隔离选项不自动覆盖这条事实路径。

源码还有跨会话事实学习 `learnAcrossAll`；默认配置 `evolveEnabled: true`，成长路径 `evolveAcrossAll` 使用多会话材料，并在生成指引里硬编码特定性格基调。这些默认做法不应直接视为符合本产品允许用户决定成长与人格的要求。

进一步看实际接线：[`memory-decay.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/memory-decay.mjs) 的 QQ 消息转换路径将 `isOwner` 和 `direct` 设为 `false`；因此**该路径本身**没有把 QQ 主人身份传进记忆卡，其他路径是否补足需要另验。`engine.mjs` 确实会把记忆卡与事实块加入回复上下文；[`diary.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/sc/diary.mjs)也有 AI 视角日记和复盘设计，但模型写的日记不能自动当成已核验的真实经历。默认 `crossContext: true` 是另一条跨对话关联路径，应与事实块分别评估。

**删除边界**：`learn.mjs` 会向 `learned-full.jsonl` 追加归档，而 `removeFact` 在已核对函数中只从当前事实集合移除。记忆卡底层虽定义全量JSONL归档，但当前`memory-decay.maintain`没有传`fullPaths`，这条实际维护链没有启用归档兜底，详见14.10。不能声称用户删除覆盖所有旧副本，也不能声称全部被衰减记录都已安全归档。

当前项目已有 [read_memory / write_memory 和 SOUL 注入](D:/project/learning-harness-agent/code/harness-plugin/src/tools/register-workspace-context-tools.ts:119)：在授权开启时采集真实用户消息到文件记忆，`write_memory` 要求摘录本轮用户原话并由 Core 复核；长期记忆可按授权在个人或工作区范围使用。`mentor-persona` 是可读取的人格风格配置，工作区 SOUL 是用户资料的投影；这两者不等于已经实现 AI 自身经历和共同经历的独立记忆。`partner` 名称只是既有槽位，不能当成完整的伴侣记忆服务已接入。桌宠/实时语音共用链路也未证实。现成项目对比见下表；第三方系统不能直接覆盖现有记忆真源。

以下社区数字是 2026-11-09 查询时约数，仅用来观察社区，不代表质量或兼容性；未找到的信息明确写为未核实。**所有候选均未由本轮在 rc.5 实测。**

本表是围绕可行架构做的候选初筛，不是完整插件验收：各项目最近提交、完整 Release 历史、全部依赖许可和实际 CPU/内存/磁盘/Token 数值尚未逐项核完；安装或纳入发行包前需继续补齐，不能把 Star 当成维护和技术质量的证明。

| 现成方案 | 适配与可参考能力 | 主要代价和结论 |
|---|---|---|
| [MemOS 本地插件](https://github.com/MemTensor/MemOS/tree/main/apps/memos-local-plugin)，仓库约 12.3k Stars / 1.1k Forks | 有 DSH Cordis 适配和 SQLite；[main 源码清单](https://github.com/MemTensor/MemOS/blob/main/apps/memos-local-plugin/package.json)的 peer 范围包含 rc.5，开发依赖锁 rc.3。 | **关键版本差异**：2026-11-09 直接查 npm `@memtensor/memos-local-plugin` 的 latest 为 `2.0.21`，其 DSH peer 仍为 `<0.2.0`，因此该已发布版本的声明范围不含 rc.5；不能用 main 的声明冒充 npm 成品可安装。rc.5 未实测。Node 22、原生 SQLite、默认跨会话 profile、自动采集、仓库与子包许可证需进一步核查。 |
| [ReMe DSH 插件](https://github.com/agentscope-ai/ReMe/tree/main/integrations/dsh)，仓库约 3.8k / 345，Apache-2.0 | 有 DSH 插件；[文档](https://github.com/agentscope-ai/ReMe/blob/main/integrations/dsh/README_ZH.md)说明按需 `reme_search`、会话结束批量整理、定时整理；清单开发依赖锁 `0.2.1-rc.2`，文档示例联调使用 `0.1.5-rc.2`。 | 候选：peer 范围覆盖 rc.5，但 rc.5 未实测；需额外 ReMe Python 服务，自动整理会增加模型调用；`rootAgentsOnly` 默认开启，子 Agent 不会自动收到记忆指导。 |
| [LivingMemory](https://github.com/lxfight-s-Astrbot-Plugins/astrbot_plugin_livingmemory)，约 433 / 65，AGPL-3.0 | AstrBot 生态中已有记忆生命周期、检索、来源及人物/会话隔离的实现；是部分 QQ 大肥鱼项目使用的方案。 | 可借鉴交互和记忆生命周期；本轮未找到 DSH 原生适配，直接移植需额外评估 AGPL 及分发义务。 |
| [Mem0](https://github.com/mem0ai/mem0)，约 68.7k / 8.2k，Apache-2.0 | 高社区关注度；SDK 支持用户、Agent、运行等范围。 | 本轮未发现官方 DSH 插件或 rc.5 证据；记忆提取、向量/嵌入可能引入模型调用与依赖。先研究身份与 API，不作为现阶段直接安装决定。 |
| [memU](https://github.com/NevaMind-AI/memU)，第三方统计约 14.6k / 1.1k | 以可读文件和检索作为设计方向。 | 外部许可信息不一致、未找到 DSH 原生插件；许可证和本地部署边界需核实，暂列观察而非采用。 |
| [Letta / MemGPT](https://github.com/letta-ai/letta)，约 25.4k / 2.7k，Apache-2.0 | [记忆架构资料](https://github.com/letta-ai/skills/blob/main/letta/agent-development/references/memory-architecture.md)区分用户、人格等常驻块与按需检索的历史。 | 值得借鉴人格与用户信息分离、按需召回；它是独立 Agent 平台，本轮未找到 DSH 原生插件，不引入第二套 Agent Loop。 |
| [AIRI](https://github.com/moeru-ai/airi) | 本轮继续读取了语音发送、聊天组装和记忆仓库的实际代码，详见第 9 节；已有按角色读取人格与记忆、语音进入同一聊天发送流程的实现。 | 可以从设计参考升级为具体调用链参考；本轮未运行 AIRI，不能据代码宣称实际设备效果或 DSH rc.5 适配通过。 |

**推荐的验证方式**：先保留当前项目已有记忆能力作为对照，分别研究 MemOS 的 DSH 适配与 ReMe 的文件化记忆，不同时接入两套自动记忆。重点检查：用户/AI/共同经历能否分区、会话选择与跨会话权限、纠错和删除是否能传播、整理是否额外调用模型、进程崩溃与版本升级如何恢复。每个候选都要在用户授权的隔离环境做真实 rc.5 和 Electron 打包验证后再决定。

**建议的最小产品契约（设计建议，不代表已实现）**：每条记忆保存类别、涉及的用户/搭子、来源事件、时间、可使用范围、版本与更正/删除状态。用户偏好来自真实用户表达；AI 的真实经历关联它确实完成或参与的可追溯事件；用户也可给搭子设定虚拟背景，将其标记为角色设定。共同经历关联双方参与的事件，不能把 AI 的角色台词自动当作事实。人格基础配置与成长记录分开，用户能决定是否成长、查看和撤销变化。文字、语音与桌宠请求同一份获准记忆；子 Agent 只取得主 Agent 派发任务所需的子集。会话知识库选择是另一项独立的数据和权限。

### 5.3 桌宠、开口和主动互动

**证据**：`dsh-pet` 有独立的[聊天](https://github.com/PC2005-cloud/dsh-pet/blob/c25386848f70f6e40902e4376f6e7b1e196bc326/dsh-pet/src/host/chat.ts)和[聊天记忆](https://github.com/PC2005-cloud/dsh-pet/blob/c25386848f70f6e40902e4376f6e7b1e196bc326/dsh-pet/src/host/plugin/chat-memory.ts)；当前项目 [playback-channel.ts](D:/project/learning-harness-agent/code/desktop/src/main/media/playback-channel.ts:26)要求主窗口可见且聚焦。

**建议**：保留和改造合适的 2D 形象、动作、右键菜单，把宠物消息、开始通话、用户指定动作路由到同一个搭子与用户选择的会话；不要让宠物在独立历史里另养一个人格。主动搭话采用用户可控制的开关、频率和免打扰设置；空闲检测可以使用本地事件，真要生成新内容时才按需调用模型。启动大肥鱼招呼设开关，具体声音与音频授权另验，不强制每次额外调用模型。

**待验证**：桌面悬浮窗与主窗口音频路由、系统焦点、打断、离线/模型不可用、持续语音通话、用户自定义角色的素材格式，以及声音/素材许可。

## 6. Super Agent 的位置

[官方 Super Agent 原型的执行器](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/executor/dsh.ts)按任务管理 worker Session 和工作目录；[Session 初始化代码](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/app/sessions.ts#L132-L149)设置 `danger-full-access`。它是可研究的原型，不等于必须引入。

先验证官方 Team 是否足以管理子 Agent；确有队列、隔离工作目录、恢复等未满足需求，再逐项比较、按最小范围改造。直接接入必须重新审查权限与执行边界，不能继承宽权限默认值。

## 6.1 最可能的源码改造位置

这是基于源码的实施建议，并非已经修改，也不是确定一定要改内核：

| 位置 | 计划承担的职责 | 为什么先放这里 |
|---|---|---|
| rc.5 profile/插件组合 | 启用并配置官方 Agent Teams、持久 Session 和产品所需工具；每个主/子 Agent 绑定正确权限。 | 官方已有 Team 服务；当前项目 `subagents: false` 和启动检查是明确禁止边界，仅改一个开关并不足够。 |
| 主会话的输入与知识库插件 | 在 Composer 插槽提供选库，保存 Session → library ID/版本；检索前校验选择和授权。 | rc.5 已有 list Slot；现项目的选择器和 selection/revision 是可借鉴的现成实现。 |
| 会话上下文/工具适配层 | 按需把当前图选区、选择的库、允许的记忆与权限交给主/子 Agent，并在返回时检查来源和版本。 | 官方有 [followup/steer/inject](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/core/agent/src/runtime-types.ts#L199-L221)、`agent/pre-step` 等扩展；当前项目已有 `host-session-bridge.ts` 和工具 guard。 |
| 受控文件、命令与权限层 | 控制主/子 Agent 的读取、创建和运行；用户决定是否调整实践范围；处理撤权和结果过期。 | 官方任务板的 `writeScopes` 仅为提示。应使用工具注册与 [DSH 工具执行 guard](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/core/tools/src/index.ts)保护实际执行，而不是仅放提示词。 |
| 右侧图插件和资产服务 | 注册右栏图标签；维护 Graph Spec、版本、来源、节点上下文和用户修改。 | rc.5 已有右栏标签 Slot；现项目已有 React Flow 和图发布接口。 |
| 语音与桌宠适配 | 把通话、宠物消息、动作与主 Session 和人格/记忆访问接口关联。 | 语音和桌宠候选已有自己的接线与数据，必须处理与产品主 Session 的归属；不能把产品逻辑只复制一份到每个插件。 |
| DSH `agent-loop` 内核 | 暂不预设修改。 | 官方已有上下文和工具扩展面；只有实际最小链证明必需行为无法表达时，才定位到具体缺口并做最小修改。 |

## 7. 建议的验证顺序

1. **确认目标版本和工程**：列出 rc.5 的实际源码、打包方式和现有 UI 插件插槽；当前仓库与 rc.5 不混称。
2. **做一条最小贯通链**：当前会话选择一份知识库 → 文本请求 → 主 Agent 按需派子 Agent → 子 Agent 使用同一份获准资料 → 结果带引用返回原会话。
3. **加图**：右侧 React Flow 展示架构图，选中节点后把图版本与选区交给同一主 Session；检查引用及来源版本。
4. **加实时语音**：通过用户选定语音方案完成接入、工作交接、结果返回与打断；明确说话状态与失败状态。
5. **接桌宠与人格记忆**：同一搭子通过桌宠接收消息和可选主动互动；验证人格版本、记忆访问、切换与删除。
6. **最后验证交付**：Electron 随包依赖、插件许可证、真实 Windows 窗口、语音设备、提供商费用及失败恢复分别验收。源码存在、离线测试和真实设备证据分开记录。

建议最先验证的例子：用户在 Docker 会话选择 Docker 知识库，语音说“解释架构并帮我准备一个自己实现的小项目”。主 Agent 可派子 Agent 查选中知识库，右侧生成有来源的架构图；用户选择容器运行时节点继续问。项目脚手架按授权准备，核心由用户完成。语音、图和桌宠都归到这个主会话；另一个 Python 会话不会自动获得 Docker 库权限。

## 8. 尚未确认的事项

- `dsh-dafeiyu-home` 的 npm 包与用户先前提供的 GitHub 地址相互对应；该 GitHub 地址不可访问，仓库 Stars/Forks、发布包与 Git 仓库的对应关系及用户是否指这份插件仍待确认。
- 最终 rc.5 工程与 Electron 打包入口；插件在该环境的实际兼容性。
- 采用哪一套长期记忆项目、在哪些情况下保存/召回，以及用户可调整的成长方式。
- 指定大肥鱼声音、形象、动态素材的可用性和授权。
- 多 Agent、知识库、图、语音、桌宠联合运行的真实测试证据；本报告没有进行安装或运行验证。

## 9. 同类项目实际怎样共享：源码调用链核对

本节按用户要求先读同类项目实现，再评估可借鉴之处；没有安装、构建或运行这些项目。Star/Fork 是 2026-11-09 查询时数字，源码引用固定提交，可供复查。

| 项目与核对版本 | 社区及许可 | 已读源码说明的共享方式 |
|---|---|---|
| AIRI，`e677264de6ad6c506ba2844ff4b5eed87c0e3fc9` | 约 51.2k Stars / 5.2k Forks；MIT | 语音输入进入原聊天发送流程；同一会话的角色身份决定人格和记忆工具；记忆存储与多窗口更新有独立仓库。 |
| Open WebUI，`b0e6098e940942281d9c83f3529ea117287a3a22` | 约 158.2k / 23.0k；自定义 Open WebUI License，含品牌保留条款 | 实时语音与聊天模型分开，语音转写进入同一聊天历史；通过 bridge 同步聊天快照，并把工作请求交回原聊天流程。 |
| SillyTavern，`06bde939fb1e9c4c8d8641d810f0a916b5bce127` | 约 35.5k / 6.7k；AGPL-3.0 | TTS 消费当前聊天消息事件；摘要扩展读同一聊天上下文，保存摘要并在会话变化时校验。它不是本轮已验证的原生实时语音通话方案。 |

### 9.1 AIRI：语音走统一聊天入口，按会话角色读取人格和记忆

实际路径：

```text
voice.ts（收音/转写/语音生命周期）
  → voice-drafts.ts 的 sendDraft
  → chat.submit({ sessionId, messageId, text, speechContext, tools })
  → chat.ts 的 startSend / sessionSystemPrompt
       ├─ sessionId → characterId
       ├─ 读取该角色的人格
       ├─ 读取该角色与通用记忆的索引
       └─ 绑定该角色可读写的 memory tools
  → 会话消息持久化 + 生成 + 语音输出
```

- [voice-drafts.ts，第 72—105 行](https://github.com/moeru-ai/airi/blob/e677264de6ad6c506ba2844ff4b5eed87c0e3fc9/packages/stage-ui/src/composables/voice-drafts.ts#L72-L105)：语音草稿直接调用同一 `chat.submit`，带 Session 和消息身份，等待提交回执。
- [chat.ts，第 289—306 行](https://github.com/moeru-ai/airi/blob/e677264de6ad6c506ba2844ff4b5eed87c0e3fc9/packages/stage-ui/src/stores/chat.ts#L289-L306)：根据会话的 `characterId` 读取角色设定、生成记忆索引，不是给语音再维护一份独立人格库。
- [chat.ts，第 637—649 行](https://github.com/moeru-ai/airi/blob/e677264de6ad6c506ba2844ff4b5eed87c0e3fc9/packages/stage-ui/src/stores/chat.ts#L637-L649)：读、写、忘记记忆的工具被绑定到运行所属角色。
- [memory.ts，第 70—123 行](https://github.com/moeru-ai/airi/blob/e677264de6ad6c506ba2844ff4b5eed87c0e3fc9/packages/stage-ui/src/stores/memory.ts#L70-L123)：读取自己的角色记忆和通用记忆；用户可将条目转为通用；变化后发布通知，让窗口重新读取。
- [memory.repo.ts](https://github.com/moeru-ai/airi/blob/e677264de6ad6c506ba2844ff4b5eed87c0e3fc9/packages/stage-ui/src/database/repos/memory.repo.ts)：实际写入按锁串行化；运行只能改自身角色记录；遗忘写入 tombstone；通用记忆不能由角色随意修改或忘记。
- [session-store.ts，第 237—265 行](https://github.com/moeru-ai/airi/blob/e677264de6ad6c506ba2844ff4b5eed87c0e3fc9/packages/stage-ui/src/stores/chat/session-store.ts#L237-L265)：会话记录实际保存到 repository，非只有内存状态。

**能借鉴**：共享入口、会话→角色映射、统一记忆仓库、用户决定通用范围、多窗口通知和写入并发边界。

**不能直接照搬**：该语音输入路径会从 `activeSessionId` 选目标（[voice.ts，第 613 行](https://github.com/moeru-ai/airi/blob/e677264de6ad6c506ba2844ff4b5eed87c0e3fc9/packages/stage-ui/src/stores/voice.ts#L613)），而本产品已确认通话绑定具体会话；AIRI 的这条目标选择策略不等于我们的会话绑定要求。该路径主要通过转写接入聊天，不能拿来证明与 `dsh-livevoice` 的原生实时模型体验等价。它的角色/通用记忆划分也不自动等于本产品用户/AI自身/共同经历三类。

### 9.2 Open WebUI：两个模型上下文，通过快照、消息 ID 和任务 ID 桥接

实际路径：

```text
实时语音最终转写
  → addMessage('user', 转写, call_id/input_item_id)
  → 保存到当前聊天历史
  ├─ 普通语音回应 → assistant 转写也保存为该聊天消息
  └─ 需要工作 → 原 submitHandler，复用已有 userMessageId
                 → 原聊天模型/Agent 和工具执行
                 → 结果回到语音

聊天变化 → syncContext() → bridge.context
  → 服务端校验长度/消息角色
  → 发送删除旧快照项 + 创建新快照项的协议消息
```

- [Chat.svelte，第 2490—2529 行](https://github.com/open-webui/open-webui/blob/b0e6098e940942281d9c83f3529ea117287a3a22/src/lib/components/chat/Chat.svelte#L2490-L2529)：将当前聊天 ID、历史、消息新增函数和原 `submitHandler` 交给 RealtimeCall。
- [realtime.ts，第 375—415 行](https://github.com/open-webui/open-webui/blob/b0e6098e940942281d9c83f3529ea117287a3a22/src/lib/utils/realtime.ts#L375-L415)：先保存最终用户转写，带语音输入身份；同一输入重复事件不会再提交。
- [Chat.svelte，第 3775—3799 行](https://github.com/open-webui/open-webui/blob/b0e6098e940942281d9c83f3529ea117287a3a22/src/lib/components/chat/Chat.svelte#L3775-L3799)：工作请求复用已经存在的语音消息 ID，避免同一句转写和任务派发各建一条用户消息。
- [realtime.ts，第 326—345 行](https://github.com/open-webui/open-webui/blob/b0e6098e940942281d9c83f3529ea117287a3a22/src/lib/utils/realtime.ts#L326-L345)：只同步有界的聊天快照；内容没变不重复发送。
- [服务端 realtime.py，第 150—191 行](https://github.com/open-webui/open-webui/blob/b0e6098e940942281d9c83f3529ea117287a3a22/backend/open_webui/routers/audio/realtime.py#L150-L191)：收到快照后先验证格式和大小，再生成旧快照删除、新快照创建的协议消息；正文强调历史发言不等于当前任务状态，不能据此重启工作。
- [realtime.ts，第 638—680 行](https://github.com/open-webui/open-webui/blob/b0e6098e940942281d9c83f3529ea117287a3a22/src/lib/utils/realtime.ts#L638-L680)：语音回答的转写/播放元数据关联到已有助手消息；没有工作助手消息时才新增语音助手消息。

**能借鉴**：这是最贴近 `dsh-livevoice` 双上下文结构的参考。它把“同一聊天记录”“工作交接”和“实时模型的聊天快照”分别处理，并用消息/任务身份保持对应关系。

**边界**：本轮验证的是代码路径，不代表其实际提供商一定接受所有协议，也不代表已发出的内容能从所有模型状态中彻底撤回；本轮没有核实它的实时语音分支完整共享全部长期记忆和角色设定。其[许可证](https://github.com/open-webui/open-webui/blob/b0e6098e940942281d9c83f3529ea117287a3a22/LICENSE)含品牌保留要求，源码移植与产品改名必须先核清适用条款，不能按 MIT 默认处理。

### 9.3 SillyTavern：语音输出与摘要扩展读取同一个聊天上下文

- [TTS 扩展](https://github.com/SillyTavern/SillyTavern/blob/06bde939fb1e9c4c8d8641d810f0a916b5bce127/public/scripts/extensions/tts/index.js#L1574-L1581)监听角色消息呈现、用户消息呈现和聊天切换等事件；再用 `getContext().chat[messageId]` 取原消息、按角色声音生成 TTS，不额外生成另一份聊天答案。
- [摘要扩展](https://github.com/SillyTavern/SillyTavern/blob/06bde939fb1e9c4c8d8641d810f0a916b5bce127/public/scripts/extensions/memory/index.js#L399-L408)检查 chat/group/character 身份变化，丢弃过期摘要；消息删除、编辑和重生成也会影响已保存摘要（第 450—462 行），摘要通过扩展提示接口送回同一个聊天上下文。

**能借鉴**：表达输出消费已经生成的答案；摘要和历史要随着修改失效。**边界**：这是角色聊天/TTS与摘要实现，不等于原生实时语音或通用 Agent 编排；AGPL-3.0 复用需要遵守对应许可，不能假定可直接作为宽松许可证插件打包。

### 9.4 对 DSH 的研究结论

先以这三条真实实现作为依据：文字、宠物入口可参考 AIRI 的统一发送入口；保留 `dsh-livevoice` 时，可重点研究 Open WebUI 的双上下文快照桥接、转写复用消息身份及结果回传；宠物气泡、动作和普通朗读可参考 SillyTavern 的事件消费方式，不必再生成第二个答案。具体是否移植源码，需分别核版本、许可和 DSH 接口。

这些项目都不是本轮已验证能安装到 DSH rc.5 的插件；研究结论不能替代目标版本接线和真实语音验证。

## 10. 用户在 IDE 写代码时，大肥鱼怎样主动陪伴

用户补充的目标：用户在自己的 IDE 写代码，大肥鱼能了解当下在做什么，结合之前的交流、人格与记忆，适时调皮、夸一句、关心或接住卡点。统一上下文的服务价值应体现在这种连续互动；不把每次观察都变成代码审查或教学任务。

### 10.1 先看指定大肥鱼插件的实际做法

对 `dsh-dafeiyu-home@1.3.4` 继续读了主动链路：

```text
push.mjs 的周期检查
  → 本地时段/间隔/近期交流等判断
  → 可选的模型自检：现在要不要主动、找谁
  → 拼入目标会话的近期聊天、人格、可用记忆与摘要
  → 生成自然话语，也允许跳过
  → 重复检查
  → 真实发送
  → afterSend 把刚才说的话写回对话记录
```

证据：[`purpose.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/purpose.mjs)、[`push.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/push.mjs) 的 `tick/pickProactiveTarget/pushOnce/afterSend`、[`persona.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/persona.mjs) 的上下文组装。

关键参考是：**有机会开口时，结合之前聊过什么再决定要不要说；主动说完还得进入自身后续可用的记录。**但该路径的空闲依据主要来自 QQ 入站消息时间，不能把“QQ 安静”解释为“用户 IDE 卡住”。已检查的主动链路没有提供可靠的 IDE 代码观察接线；它本身不足以实现这一新增场景。

### 10.2 找到更贴近的同类实现：MerZlin/dsh-pet-indesktop

[项目](https://github.com/MerZlin/dsh-pet-indesktop)查询时约 **3195 Stars / 226 Forks**，仓库 MIT；核对固定提交 `34d810b1eadd98d00e7cb9b3b51428a45b5bf03e`。

实际源码不是只有计划文档：

1. [`pet/proactive/__init__.py`](https://github.com/MerZlin/dsh-pet-indesktop/blob/34d810b1eadd98d00e7cb9b3b51428a45b5bf03e/pet/proactive/__init__.py) 的 `ProactiveScreenWatcher` 检查功能开关、前台应用白名单、窗口停留等条件；后台截取窗口，并在抓图前后复核前台窗口身份。
2. 同文件 `_on_frame_ready` 用图像 dHash 检查画面变化，再经频控判断，满足条件才发视觉请求，避免每轮检查都调用模型；关闭功能后的迟到结果会被代次校验丢弃。
3. [`pet/vision.py`](https://github.com/MerZlin/dsh-pet-indesktop/blob/34d810b1eadd98d00e7cb9b3b51428a45b5bf03e/pet/vision.py#L302-L364) 的 `_post_vision_request` 将截图、前台应用信息、角色设定与短期活动记忆一起用于生成简短回应，允许关心、吐槽和好奇等表达。
4. [`pet/proactive_limiter.py`](https://github.com/MerZlin/dsh-pet-indesktop/blob/34d810b1eadd98d00e7cb9b3b51428a45b5bf03e/pet/proactive_limiter.py) 实际实现停留、冷却、请求间隔与次数控制；这些默认值是对方项目的选择，不是本产品已经批准的限制。
5. 视觉回复驱动桌宠气泡，再经 `on_look_synced` 同步；[`pet/app.py` 的 `sync_look_to_chat`](https://github.com/MerZlin/dsh-pet-indesktop/blob/34d810b1eadd98d00e7cb9b3b51428a45b5bf03e/pet/app.py#L1228-L1265)写入它自身的角色聊天记录。

**与本产品的差异**：这是 Python/Qt 独立桌宠及其自身聊天实现；附带的 [`@dsh-pet/bridge`](https://github.com/MerZlin/dsh-pet-indesktop/blob/34d810b1eadd98d00e7cb9b3b51428a45b5bf03e/integrations/dsh-pet-bridge/package.json)主要桥接 DSH Agent 状态，不证明这些主动识屏对话已共享 DSH 主 Session。当前识屏 watcher 的实现条件包含 Windows；不能泛称全部平台完整可用，更不能当成 DSH rc.5 实测插件。研究可借鉴观察触发和回复回写，暂选的 PC2005-cloud/dsh-pet 不因此被自动替换。

### 10.3 对 Learning Harness 的具体启发

建议研究的连续路径是：

```text
获准的项目文件/运行结果，或用户开启的窗口画面
  → 形成“现在确实观察到了什么”的有来源事件
  → 交给绑定的 DSH 会话，连同正在讨论的目标与获准记忆
  → 主 Agent 判断现在是否有值得说的话，也可保持安静
  → 通过正在连接的语音或桌宠表达
  → 记录确实说了什么，供后续接话与可选记忆使用
```

代码与画面有不同证据能力：窗口截图能知道用户可见的局部内容，但不足以证明整个程序正确；真实代码取所选项目已保存文件，测试是否通过取对应版本的实际运行结果。当前仓库规则不读取 IDE 未保存缓冲，尚无这条完整主动观察链；若以后选择 IDE 插件或新的识屏接口，应先明确目标工程中的接口和数据范围。

示例互动是模型结合情境自主产生的，不是固定菜单或必播台词：看到用户真实保存了去重重构，可轻松评价这次变化；拿到这次测试真实通过的结果后，可以庆祝；用户反复问同一错误时，可以问是否需要一起看看。用户可选择安静、轻松陪伴或更多技术帮助；主动搭话本身不授予修改代码和执行任务的权限。

本轮提供的是源码研究和可行接法，未启动识屏、读取个人 IDE、安装项目或运行真实模型；尚不能证明主动陪伴效果、延迟和成本已经达标。

## 11. 复用已开启的 DSH 电脑操作：rc.5 源码专项核对

用户确认：目标锁定版本已经具备并开启电脑操作能力。本节以此为用户提供的运行状态，继续核对官方源码的接线；本轮没有检查个人配置、操作 IDE 或实际截图，不将“本轮未实测”说成“版本不具备”。

### 11.1 官方源码里确实有可复用的观察通路

- [`experimental/cua/src/api.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/experimental/cua/src/api.ts#L100-L117)的 `getScreenshot` / `getAXStateAndScreenshot` 取得所选应用窗口的截图与状态。
- [`experimental/cua/src/index.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/experimental/cua/src/index.ts#L113-L133)及第 237—252 行检查图像模型路由、接纳图片附件，并把图像和元数据放进模型可见工具结果。官方说明指出观察与操作走正常 Session 历史。
- 该共享 CUA 对象 API 的原生提供方 [`cua-macos`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/experimental/cua-macos/README.zh.md)以 macOS 为主，不能把它的 Windows 开发状态等同于整个 DSH 没有其他电脑操作途径。
- rc.5 还提供 [`computer-use-cua-driver-native`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/experimental/computer-use-cua-driver-native/README.zh.md)和[外部 Cua Driver MCP 提供方](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/experimental/computer-use-cua-driver-mcp/README.zh.md)。原生包明确锁定 `@trycua/cua-driver@0.28.0`；对应上游有 [Windows 原生应用观察与操作说明](https://github.com/trycua/cua/blob/cua-driver-rs-v0.28.0/libs/cua-driver/rust/Skills/cua-driver/WINDOWS.md)。这是源码/上游支持依据，仍不代替用户实际加载提供方、目标 IDE 和模型路由的运行验收。
- [`computer-use` 服务](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/computer-use/computer-use/src/index.ts)只允许一个提供方占位。产品应先复用已经启用的提供方，不再平行加载另一套相互争用的电脑控制服务。

### 11.2 “看得到”和“主动说一句”是两个源码环节

电脑工具负责取得某次实际观察；它不自动等于持续观察、理解用户状态或主动搭话。AIRI 的现成思想对此有具体代码：

- [`vision/orchestrator.ts`](https://github.com/moeru-ai/airi/blob/e677264de6ad6c506ba2844ff4b5eed87c0e3fc9/packages/stage-ui/src/stores/modules/vision/orchestrator.ts#L61-L107)将截图送视觉推理；可把说明文字、图像、来源 ID 和捕获时间作为 `context:update` 发布。同一来源使用 `ReplaceSelf`，避免旧画面说明无限累积。
- [`context-bridge.ts`](https://github.com/moeru-ai/airi/blob/e677264de6ad6c506ba2844ff4b5eed87c0e3fc9/packages/stage-ui/src/stores/mods/api/context-bridge.ts#L748-L784)接收更新并送入上下文注册表；这是为下游推理准备背景，不保证每次更新都会马上说话。
- [`character/orchestrator/store.ts`](https://github.com/moeru-ai/airi/blob/e677264de6ad6c506ba2844ff4b5eed87c0e3fc9/packages/stage-ui/src/stores/character/orchestrator/store.ts)另外处理 `spark:notify`、队列、回应和重排；只让主渲染实例消费事件，避免多个窗口重复回应。它有自身 Agent 运行体系，产品只借鉴事件与背景分开处理的思想，不据此引入第二套工作循环。

DSH 也已有对应唤醒语义：[`agent-loop/src/agent.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/core/agent-loop/src/agent.ts#L163-L172)中，`inject` 只加入背景、不会唤醒；`followup`/`steer` 会唤醒原 Agent。把观察提供给会话和触发一次主动回应，应分别选择合适入口，并带真实来源；不能仅调用 `inject` 就声称会主动开口，也不能把每张截图都变成新用户请求。

### 11.3 研究后的判断

产品不需要因为主动陪伴重新发明截图/电脑控制。应先验证已启用的电脑提供方怎样把所选 IDE 的观察送到绑定会话；借鉴 AIRI 区分“更新当前背景”和“值得回应的通知”；再参考指定大肥鱼插件的近期互动、记忆关联、可跳过、重复抑制与回应回写。

模型可以据观察提出暂时推测，但“用户正在卡住/心情不好/已经掌握”不能被截图自动确认为事实或写入长期用户画像。实际画面、跨次变化、用户此前表达与用户纠正应有不同来源标记。若实时语音模型没有已验证的图像输入能力，先由绑定会话中的支持图像的模型处理观察，再把相关结果送给通话；不能假定同一张图已被两个模型都看见。

## 12. 共享上下文的具体接线建议：谁保存、谁读写、何时同步

本节收敛共享方案，前文保留来源和候选研究。以下接口名称是产品设计建议，尚未实现或运行验证。

### 12.1 真源与归属

| 内容 | 唯一拥有者 | 其他入口怎样使用 |
|---|---|---|
| 工作对话、工具结果、任务执行 | 原 DSH Session 与 Agent Loop | 按 Session 读取正式历史与结果引用，不另造工作历史。 |
| 人格基础设定和成长记录 | 用户选择的搭子配置，带版本 | 文字、语音、宠物取得同一版本；不各保存一份可独立演化的人格。 |
| 用户、AI自身、共同记忆 | 选定的一套受控记忆后端 | 从同一读写入口按用户/搭子/Session/来源许可查询，不让两个自动记忆系统同时当真源。 |
| 当前画面、图选区、选中知识库、项目版本 | 产品插件维护的会话上下文投影 | 按 `sessionId` 关联，保存当前状态与原事件/附件引用；短期投影不冒充长期记忆。 |
| 语音最终转写 | 绑定的通话和 Session 中的真实转写事件 | 用原事件 ID 与角色做去重，给主会话下一次请求提供必要背景，向记忆后端提交有证据的候选。 |

产品只需在现有 Host/插件中实现一处会话上下文适配，聚合这些已有真源；不另建聊天窗口或 Agent Loop。该投影建议至少包含 `sessionId`、修订号、人格版本、获准记忆引用、所选库及版本、当前观察的附件/事件引用与时间、图选区和任务状态；接收方再按自己的用途得到有界子集。

### 12.2 一个事件怎样真正变成“各处都知道”

例：用户在绑定会话 S1 的通话中写代码，电脑工具得到画面事件 E1。

1. 电脑工具照常把 E1 的图像附件和观察结果放进 S1；产品适配将它登记为 S1 的最新观察，并递增上下文修订号。没有实际数据就不生成“看到了什么”。
2. S1 的主 Agent 在下一次请求组装时读取该投影及获准人格、记忆；有必要主动回应时由原 Agent 的合法 inbox 入口唤醒一次，并标明这是一条观察/主动事件。静默更新背景可使用不会唤醒的注入语义；它不自动产生回复。
3. 如果主模型已理解 E1，可把有来源的观察结论和暂时推测写回 S1 的当前状态；猜测不自动升级为用户记忆。对话和图继续使用 S1。
4. 语音适配监听 S1 的修订变化，取适合实时语音的最新状态，并送到当前通话的上下文通道；不是只在桌面数据库改个值。实时模型可据更新接话，但不再次派发同一个任务。
5. 桌宠读取 S1 的正式回复/主动表达事件，显示气泡和动作；不另调用模型再生成另一份答案。
6. 用户纠正后更新同一状态；主 Agent 下一次组装读取新版本，语音收到新版本。用户明确选择要记住的内容，或已允许的自动规则，才进入长期记忆。

### 12.3 具体代码接点与必改内容

| 接点 | 要接入的读/写 | 依据与边界 |
|---|---|---|
| 产品 `host-session-bridge` / `installWorkspaceContext` | 主 Agent 组装时按 Session 读取统一投影和记忆，现有选库和权限校验继续执行。 | 当前项目 `register-workspace-context-tools.ts` 的 `system-prompt/assemble` 已读取并复核文件记忆、SOUL、路线和资料选择；可以作为适配位置，但当前运行内核仍是0.1.7。 |
| `dsh-livevoice/src/controller.ts` 的通话初始化 | 通过绑定 Session 获取人格、必要历史/记忆和任务状态，提供给初始化请求。 | `signalLiveCall` 已接收 `instructions`；现有 `renderLiveInstructions()` 是固定模板，需要改成接受产品的获准快照。 |
| `dsh-livevoice` sideband 更新 | 订阅绑定 Session 的投影版本变化，发送有界的静默背景更新；记录同步状态。 | [`buildSessionContextAppend`](https://github.com/aa2246740/dsh-livevoice/blob/66a83058cb449ef15608573ca48eddbafb84f57c/src/protocol.ts#L291-L297)已声明 `session.context.append`，并有 `commentary`/`speakable` 通道类型。但当前controller没使用它实现产品共享，服务端实际行为未验；不能把WebSocket发送成功说成模型已经正确使用。 |
| `dsh-livevoice/src/conversation.ts` / 最终转写处理 | 从已有最终转写生成带来源的共享背景/记忆候选；与原任务交接共用输入身份，防重复。 | 不直接手改Session日志或伪造普通用户消息。当前command展示事件与用户记忆capture事件不是同一种，需显式桥接。 |
| `dsh-pet` chat入口 | 把用户消息送绑定主Session，再消费同一个结果做气泡/动作。 | 替换原先独立 `ctx.llm.stream` 聊天和宠物历史写入路径，保留形象/动作。 |
| 子Agent创建与访问 | 绑定真实子Agent身份和所属父任务，派发必要上下文；读取时重验任务许可。 | 不得拿父Session ID冒充子Agent执行身份。当前项目guard会核对实际Session；需要目标rc.5的明确委派接线，而非仅传一个ID。 |

### 12.4 尚未验证的最后一段

本地统一真源、按Session投影、主Agent读取、宠物消费结果、子Agent取任务子集，都已有可参照的代码接点。**关键未验证点是当前 `dsh-livevoice` 专用实时服务是否正确消费 `session.context.append`、是否支持预期的静默更新，以及已有内容怎样更正/撤回。**追加新版本不等于删除旧信息；涉及撤权或必须移除的内容，需要停止旧上下文使用，并按已验证能力重建通话上下文。不能把未验证的动态同步称为已经解决。

后续最小验收应具体证明：S1文字里表达一个偏好→S1通话能在获准情况下使用；S1取得一条新观察→语音能围绕它继续；语音纠正→文字端下一次请求采用新内容；桌宠消费同一回复而不另生成；S2和子Agent只拿授权子集。做这些之前，本报告提供的是可实施接线方案与明确剩余验证项，不是已完成软件。

## 13. 大肥鱼插件怎样让用户调节“调皮多少、主动多少”

用户希望可调节搭子的调皮程度与互动多少。本轮沿 `dsh-dafeiyu-home@1.3.4` 的界面、保存、配置校验、回复组装和主动调度进行了只读核对，未运行插件或真实试听。

### 13.1 现成实现已经有哪些可调项

[`client.js`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/client.js) 中有独立 `StyleTab`：界面选项先进入草稿，点击保存后提交配置；[`store.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/store.mjs) 对允许字段校验并写入 `config.json`；[`persona.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/persona.mjs) 的 `styleOf/systemPrompt` 在回复组装时消费这些设置。

| 实际字段 | 源码/界面表达 | 实际作用与限制 |
|---|---|---|
| `styleSass` | 0/1/2，界面称温和/正常/很毒 | 改变生成回复的毒舌指导，不是精确的调皮概率；0档仍保留嘴硬与损人的倾向。 |
| `styleCute` | 0/1/2，收起/偶尔/多一点 | 改变卖萌、撒娇表达倾向。 |
| `styleAction` | 0/1/2，不要/偶尔/更多 | 控制文字中的动作神态，不等于已经驱动2D桌宠播放实际动作。 |
| `styleLength` | short/normal/long | 改变回复长短倾向；不同情境仍由模型决定具体表达。 |
| `styleSwearLevel/styleFiller/styleSelfMock` | 粗口、简短敷衍和自嘲相关选项 | 属于另外的表达维度，不应把调皮与这些内容强行绑定。 |
| `styleCustomText` | 用户自定义口吻文本 | 组装时追加到风格指引中；仍是模型输入层的偏好，不是确定性执行保证。 |
| `pushEnabled/whisperEnabled` | 主动推送/碎碎念开关 | 程序决定是否启用对应主动路径。 |
| `pushSelfCheck` | 主动前先判断是否有必要 | 可能额外调用模型判断要不要说；即使触发也允许跳过。 |
| `organicRate/organicThreshold` 等 | 累积速度与主动触发门限 | [`organic.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/organic.mjs) 会实际读取，和 [`push.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/push.mjs) 的其他时段/目的/冲动路径共同影响主动频率。 |
| `voiceEagerness` | QQ语音表达积极性档位 | 影响该插件QQ语音条的选择；不能直接当成 `dsh-livevoice` 实时通话的开口频率已经受控。 |

界面还有生成一条示例的 `style/test` 调用。已读客户端把返回文本显示为 sample；不能据“试音”文案就称真实音频试听已验证。它使用保存后的配置，且生成示例会调用模型。

### 13.2 源码中确有的生效差异

- `systemPrompt` 在存在 `personaOverride` 的主人模式中跳过包含 `STYLE_SASS` 的分支；同一个毒舌档位并非在全部人设分支都以同样方式生效。若移植，需要定义用户最终生效的风格，并在界面反馈其适用范围。
- `STYLE_SASS[0]` 并非“完全关闭调皮/毒舌”，基础文本仍有固定性格倾向。调低某个数字不等于可以完全摆脱预置人设。
- 主动链路同时有 organic、purpose、drive 和 whisper 等触发路径；某个间隔字段存在，并不能证明它统一控制所有主动行为。若产品给用户一个“少说/正常/多陪我”的选择，应验证所有相关路径都会遵守。
- 动作文字、表情包、QQ语音条、实时通话和桌宠动画是不同输出；不能用一个“动作更多”字段冒充全渠道已经联动。

实际 `systemPrompt` 还包含与三档滑块并列的硬编码角色基调和行为举例；主人专属 `personaOverride` 又会跳过部分毒舌规则。因此设置项虽被真实保存并用于提示词组装，仍不能保证每位用户所有会话都获得完全一致的强度效果。这是改造时需要调整的人格装配实现，不是再增加一个隐藏提示词即可解决。

另一个值得借鉴的是：插件设置把风格控制拆成不同旋钮，主动互动则有独立开关和频控策略。`styleSass=1`控制的是回复文字的嘲讽语气，`pushMinIntervalMinutes`等控制的是主动发送路径；二者本来就表达不同用户意愿，设计上不应合并成一个“活泼度”刻度。

### 13.3 对本产品的讨论建议

建议先给用户少量有实际作用的控制，更多细项放进可展开设置；以下是建议，尚未被用户确认为最终UI：

1. **调皮程度**：不打趣/偶尔/活泼。控制怎样表达，不自动增加开口次数；幽默、轻松与侮辱性表达分别对待，沿用用户自己的人格选择。
2. **主动程度**：只回应/偶尔搭话/多陪我。由同一个主动事件调度入口影响机会、间隔与当前是否打断，不强制到点必须说话。
3. **表达偏好**：简短或详细、文字或语音、表情和桌宠动作等按实际能力提供。语音声线/语速与人格风格也要分开配置。

这些设置进入第12节的统一搭子配置和版本中，主Agent、绑定会话的语音和桌宠都使用同一份有效设置。用户临时说“这次认真一点”可只调整当前交流；长期风格不必随每次临时要求改写。人格成长与情绪变化在用户允许范围内影响表达，不自行覆盖用户选定的设置。口吻通过模型输入影响生成；保存、生效版本、主动开关、时段、取消与重复抑制则由实际代码处理。

应验证的真实效果包括：同一场景不同调皮档位是否有可辨识差异；关闭打趣时是否仍被基础人设带回毒舌；调低主动程度是否被另一触发路径绕过；用户改设置后正在连接的语音是否同步；桌宠是否只消费同一回复；不会为了每句话再调用一轮模型检查风格。以上均尚未实测，不宣称三档之间具有量化准确率。

## 14. dsh-dafeiyu-home 完整架构：发布包源码与真实调用链

本节由多路只读源码调研汇合，并由主会话复核关键调用与分支。研究对象是 `dsh-dafeiyu-home@1.3.4`，不是同名的桌宠或其他 QQ 项目；所有源码链接固定此版本。没有安装、运行或连接 QQ/B站，没有读取用户状态文件。

### 14.1 原件身份和复核边界

- [npm原始元数据](https://registry.npmjs.org/dsh-dafeiyu-home)：`latest=1.3.4`，发布于 `2026-11-03T22:59:55.922Z`；许可证字段为 MIT。
- 发布包仓库字段仍指向 GitHub 的 `your-name/dsh-dafeiyu-plugin`，当前无法访问；GitHub Stars/Forks、Git提交与原仓测试记录未能核验。
- npm给出的解包体积为 `1,759,401` 字节，fileCount字段为92；UNPKG目录列出86个文件、其中72个JS/MJS，列出文件的字节和同为 `1,759,401`。这两个计数字段不同，不把它们混为“已逐行审完92个源文件”。
- npm公布的tarball SHA1：`dfa7c406803cc635610212238778f8ff40a3fc66`；SHA512完整性字段：`sha512-G3X35sGMFIp6eXkvRUG+d5+f0nMpwSIlNz8U7CqMePVfUx9rTsFC1kY47uC/aAv4VSkBazP5Ix+/J8wIeBiaog==`。本轮读取公开发布包文件，没有另行下载tarball做独立哈希验证。
- 包清单有Node `>=22`，没有DSH版本的 `engines.dsh` 或 `peerDependencies`。README称rc.3基线；rc.5实际安装和运行仍未验。发布包不含其scripts引用的tests/scripts目录，不能直接用包内脚本证明原仓测试通过。

### 14.2 整体结构

核心判断：它是挂在DSH中的、带独立聊天引擎和本地状态的QQ陪伴插件。DSH提供插件宿主、Web服务和模型服务；普通QQ聊天没有接入某个用户DSH主Session/Agent Loop。

```text
DSH Cordis Host
  │
  ├─ index.js / apply(ctx)
  │    ├─ 注册 /api/qq-fish/*
  │    ├─ 创建 QqFishBridge
  │    └─ 启动记忆维护和每日任务
  │
  ├─ client.js 管理面板 ←HTTP→ /api/qq-fish/*
  │    人设/口吻/聊天/记忆/生活/语音/QQ与B站设置
  │
  └─ QqFishBridge
       ├─ NapCatProvisioner / WebUI登录管理
       ├─ OneBotClient ←WebSocket→ NapCat ←→ QQ
       ├─ ChatEngine
       │    ├─ 入站准入、群聊策略、媒体处理
       │    ├─ 人格+风格+历史+多套记忆+当前状态
       │    ├─ generateText → DSH ctx.llm.stream
       │    └─ 标记解析/可选重写 → QQ文字/图片/语音
       └─ ProactiveScheduler
            ├─ purpose / organic / drive
            ├─ 主动搭话 / 碎碎念
            └─ B站浏览、分享和可选发布

主体状态：$DSH_HOME/qq-fish 下的JSON/JSONL文件
部分生活模块：另有硬编码 /root/.dsh/qq-fish 路径
QQ对话归属：private:<QQ号> / group:<群号>
DSH模型请求：固定插件调用身份，不是上述QQ会话的原生DSH Session
```

### 14.3 模块与实际职责

| 层次 | 源文件/入口 | 真实责任 |
|---|---|---|
| 插件组合 | [package.json](https://unpkg.com/dsh-dafeiyu-home@1.3.4/package.json)、[cordis.patch.yml](https://unpkg.com/dsh-dafeiyu-home@1.3.4/cordis.patch.yml)、index.js:248 | 声明host/client，插入Cordis节点，创建桥接对象与API。host注入项为webServer、stickers。 |
| Web面板 | [client.js](https://unpkg.com/dsh-dafeiyu-home@1.3.4/client.js):2164、6904、7171 | ModuleLoader加载React界面；sidebar.panellist/main Slot挂载；同源API请求与状态轮询。它是插件自己的管理面板。 |
| HTTP入口 | [index.js](https://unpkg.com/dsh-dafeiyu-home@1.3.4/index.js):283、1152 | 分发状态、配置、记忆、语音、平台连接和动作API；异常常转为HTTP200的`ok:false`信封。 |
| QQ连接与供应 | [bridge.mjs](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/bridge.mjs):85、1136；napcat.mjs/webui.mjs | 建立或管理QQ桥、扫码和联系人；构造聊天与主动调度器；入站事件交ChatEngine。 |
| OneBot传输 | [onebot.mjs](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/onebot.mjs):227、278、334 | WebSocket连接、事件派发、action响应关联、心跳、重连与消息发送。 |
| 对话协调 | [engine.mjs](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/engine.mjs):437、574及reply方法 | 准入、策略、历史记录、上下文组合、生成、回复修正、媒体与动作处理。 |
| 模型适配 | [llm.mjs](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/llm.mjs):45、91；hostdeps.mjs:85 | 查找DSH模型运行时、选择provider/model，使用BlockAssembler消费流式响应；复用模型服务。 |
| 人格与风格 | persona.mjs、persona-evolve.mjs、eq.mjs | 构造角色、口吻、情境指导；人格成长另存；部分不合格回复再生成。 |
| 记忆 | learn.mjs、memory.mjs、memory-decay.mjs、sc/memory-card.mjs | 事实提取、旧对话关键词召回、记忆卡摄取/衰减/归档，是多套不同机制。 |
| 生活与模拟状态 | vitals/body/schedule/dayplan、sc/diary、sc/promise | 模拟角色状态、日程、日记复盘和承诺；这些变量不证明真实情绪或心理学有效性。 |
| 主动决策 | push.mjs、purpose.mjs、sc/purpose-engine.mjs、organic.mjs、drive.mjs | 心跳、门限、动机和候选对象判断；生成并发送主动消息。 |
| 自我维护 | life/curiosity/intent/reinterpret/social/self/selftune | 里程碑、好奇心、意图、回顾解释、社交状态、自述与受限自调；分别通过实际调用点接入。 |
| 媒体与语音 | asr/tts/voice-config/pronunciation/audio-analyze、image-pack、stickers与sc/sticker-* | 音频转写、TTS语音条、图像与表情包处理；不是原生全双工实时通话。 |
| 外部社交 | lib/bili/*、biliwatch、bilishare、qzone | B站读取、登录、分享、发布与计数；QQ空间另由qzone和OneBot动作处理。 |
| 本地存储与维护 | store/redact/usage/ledger/netguard | 配置和聊天存储、脱敏、显式调用计量、指纹账本与部分出站URL检查。仅有防护模块不证明覆盖全部路径。 |

最后两行中B站与QQ空间属于不同平台；qzone不是B站API。表格按对外平台能力归组，不将它们说成同一协议。

### 14.4 普通QQ对话的完整路径

1. `bridge.connectBridge()`（bridge.mjs:1136）创建OneBotClient，`onEvent`送入`engine.handle(event)`。
2. `ChatEngine.handle`（engine.mjs:437起）处理风险确认、自己的消息、重复事件、访问范围、媒体及私聊/群聊策略；有的群聊候选需要额外模型判断是否接话。
3. `processInbound`（engine.mjs:574起）把获准入站消息记到插件自己的日志，检查自动回复及相关限制；群聊可合并/排队处理。
4. `reply`读取按QQ conversation归属的历史，组装persona/style、事实/记忆卡/旧对话、心情/日记/约定，以及按需搜索、技能和媒体内容。
5. `generateText`（llm.mjs:45–128）选择模型并调用`ctx.llm.stream`。请求的`sessionId`是固定插件调用身份，内容由插件构造；这不会自动读取原DSH主会话的人格、历史、选库或工具。
6. 生成后解析内部标记。情境检查、重复检测和引用处理可各自触发额外重写；配图审核也可能再调用视觉模型。插件并非严格“一句回复只调用一次模型”。
7. 文字、图片和语音分别通过OneBot发送，再写自身日志和部分usage。用户在DSH主会话里是否能感知这些记录，当前没有接线证据。

**工作模式的重要更正**：`chatMode`虽然在面板上有daily/work切换、配置也保存它，但完整engine.mjs中没有读取这个字段的执行分支；llm和bridge也未找到据它调用原DSH Agent的接线。界面文案“完整Agent”不能当作已经具备的事实。

### 14.5 “技能”和“自调”不等于DSH原生工具

[`skills.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/skills.mjs)先把技能描述放进模型输入，再检测文本中的`[skill:id 参数]`；`runSkill`执行内置函数，或动态import用户技能目录中的代码。engine将结果追加进回复。这是插件自己实现的文本标记协议，不是DSH原生工具schema/Agent工具流水线。

[`selftune.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/selftune.mjs):38定义可调整字段；engine解析`[tune:...]`后调用`applyTune`，由白名单、类型/范围和次数逻辑处理，再调用saveConfig并写调节记录。`[propose:...]`则形成面板待处理提案。它能影响语音积极性、发送节奏等；不能把“用户可调”直接推断为“配置永远不会被AI改变”。

移植到学习产品时，技能、任务和自调必须接回已经批准的工具/权限和用户偏好边界，不能把这些动态代码执行和配置写入能力直接交给全部主/子Agent。

### 14.6 主动互动的真实路径

`ProactiveScheduler.start`（push.mjs:98）注册45秒心跳和20秒首次检查；桥上线后启动，断开/释放时停止。`tick`（177）在`pushEnabled`开启时组合organic、purpose和drive路径；这些条件是判断机会，不等于每45秒发一条消息。

`pushOnce`（516）取得目标、检查发送条件，按配置调用`pickProactiveTarget`（444）让模型决定要不要主动/找谁，再用persona、目标历史、记忆和近期材料生成；可以跳过，经重复检测后才发送。`afterSend`（778）把实际输出和usage记回QQ对话，后续才能继续这个话题。`whisperOnce`（723）是另一条独立碎碎念路径。

同一个tick还包含角色状态推进、日程以及B站相关活动。`pushEnabled=false`不自动代表所有后台活动停止；各分支的开关、实际平台登录和调用条件需要分别核验。默认值不能替代行为审查，文档中“固定90分钟”等简述也不覆盖多路径实现。

### 14.7 语音与外部平台的真实边界

- [`asr.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/asr.mjs):178将收到的音频交给云端转写，或走本地SenseVoice路径（84）。本地模型目录和模块解析基址有Linux开发路径默认值，需要对应资源、ffmpeg和运行时适配。没有发现实时麦克风/WebRTC全双工会话，因此不能替代dsh-livevoice。
- [`tts.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/tts.mjs):211合成语音，309转成OneBot可用的base64语音段。Breeze失败的实际分支会再试一次后返回失败，不回退Edge；Edge路径最多尝试三次。顶部“失败回退Edge”注释与实际分支不同，以代码为准。语音样式影响语速/音调等，音色另选。
- [`voice-config.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/voice-config.mjs):41、62、90分别提供统一状态、保存和真正音频预览；config.json保存开关/风格，tts-breeze.json保存相关引擎配置。这与第13节的style/test文字示例是两个不同接口。
- [`bili/auto.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/bili/auto.mjs):100/116由模型生成动态/评论，经计数等条件后调用平台发布函数；dry分支只生成。它是平台动作，不是聊天文本自动就算已发布。
- [`biliwatch.mjs`](https://unpkg.com/dsh-dafeiyu-home@1.3.4/lib/biliwatch.mjs):67的已读路径主要取得推荐项、标题、简介和详情，再请模型生成感想；此处没有证明模型收到整段视频。代码还可能按默认allowWrite写观看进度、点赞或收藏。不能把日志“看了视频”当作完整视听经历，也不能直接拿这种感想写成本产品的已核实AI经历。

### 14.8 本轮确认的工程限制

| 发现 | 实际证据 | 对接前的含义 |
|---|---|---|
| 不共享DSH主Session | llm.mjs:91固定调用身份；engine自建历史与上下文；未调用原Agent执行入口 | 共用DSH模型服务不足以实现本产品统一上下文。 |
| 部分配置只是界面/保存 | chatMode无执行读取；多个主动分支各有条件 | 必须核实每个用户设置实际控制的运行路径。 |
| 辅助调用没有全部进入插件用量统计 | generateText返回usage但不计量；学习、人格演化、日记等路径未显式recordUsage | 面板数字不能当作插件所有模型调用的总费用。 |
| 生命周期漏清定时器 | index.js:1186创建dailyTimer，1190–1195 cleanup未clearInterval(dailyTimer)；bridge.dispose也不持有它 | 重载后的任务重复等风险需要修复和运行验证；unref不等于停止。 |
| 多套记忆作用域不同 | learned全局事实、按conversation历史、全局记忆卡与档案并存 | 统一授权、纠错、删除和来源需重新接线，不能统称已经隔离。 |
| 状态根目录并未统一 | social/curiosity/intent/reinterpret使用硬编码`/root/.dsh/qq-fish/*.json`，本地ASR也有Linux路径默认值 | 改DSH_HOME或在Windows/Electron运行时，这些模块不能假定自动跟随主状态目录。 |
| 路由身份控制未由插件自身证明 | 自有prefix handler未见认证/CSRF中间件；风险确认是另一层 | 是否由Host统一保护还要查宿主，不能只凭本包判安全或判公开暴露。 |
| 发布/资源依赖有环境假设 | 无DSH peer版本；hostdeps动态寻找宿主模块；本地ASR/Edge/ffmpeg依赖 | rc.5和Electron依赖闭包、真实声音与退出行为必须另验。 |

这些是静态源码结论，未以真实平台运行重现。本节不是整包漏洞审计或每个算法的正确性证明。

### 14.9 对Learning Harness的复用裁决建议

可以重点参考：用户可调口吻的UI→配置→生成链，真实互动回写、允许不回应、重复抑制、基础人格与可管理成长记录，以及模拟状态对表达的影响。应改造：把输入与任务送回绑定的原DSH Session，把记忆/人格与用户偏好交给一套受控真源，把主动事件来源和语音/桌宠呈现接到同一条记录上。

QQ/NapCat供应、B站发布、模拟生活和自调都只是可选实现参照；本产品没有因此决定全量引入。特别是插件的ChatEngine、自有文本技能和全局记忆，不能不经适配就变成本产品第二套工作系统。源码架构已能解释它如何运转；是否满足用户需要的实时陪伴效果与rc.5兼容性，还需要目标环境验证。

### 14.10 人格、用户事实与共同经历的实际持久化链

| 状态 | 真实写入/读取链 | 文件与作用域 | 当前接线边界 |
|---|---|---|---|
| 聊天原文 | OneBot→engine→appendMessage；reply按QQ conversation取历史 | messages.jsonl；private/group key | 插件自己的聊天历史，非DSH主Session。 |
| 人物事实 | engine.maybeLearn→learnAcrossAll→learnFromRows→addFact；reply→factsBlock | learned.json；新事实另追加learned-full.jsonl；源人物有QQ ID，但全量学习会话折成all/shared | 自动学习按当前会话计数后可汇总其他会话；注入不按scope隔离。更新/合并不回写旧归档，删除活动项也不删旧归档。 |
| 旧消息与日摘要 | reply→searchRelated/recentNotes→replyPrompt | 同会话历史；daily-notes.json读写函数 | 当前链未找到saveNote调用，不能声称日摘要自动生成。 |
| 衰减记忆卡 | index启动30秒后/每10分钟→memory-decay.maintain→maintainMemoryCard；reply→promptBlock | memory/memory-card.json、可读md、qq/bili prompt md | 当前wrapper以最近QQ日志构造输入，不传biliEntries/fullPaths；未使用定义的inbox追加函数作为主要输入。 |
| 记忆卡全量档案 | 底层定义archiveDecayedToFull/saveFullMemoryCard | full JSONL/stats/md等路径 | 归档分支需要fullPaths；当前wrapper没传，不能把底层函数存在当成档案已写入。活动卡衰减/压缩可移除记录。 |
| 角色日记与复盘 | index.runDailyTasks→generateDiary/generateReview→saveDiary；reply→renderDiaryPrompt | diary.json；全局角色状态 | 有模型调用；最多保留400条日记/60份复盘。普通回复注入日记，未见persona-evolve直接读取日记/复盘。 |
| 承诺 | engine解析回复→detectPromise/结算→savePromises；回复前注入待办 | promises.json；带conversation | 本地规则，不是独立共同经历数据模型；面板可增删/标完成。持久化分支仍需回归验证。 |
| 人格成长 | 成功回复→maybeEvolve→按天条件→evolveAcrossAll→addTrait；回复附traitsBlock | persona-traits.json；全局，无平台/会话scope | 模型从聊天而不是日记中提取附加条目；原始persona留config。当前自动路径按时间，不是旧消息计数器。 |
| 模拟角色状态 | push心跳或回复后→driftMood/reactToText→writeMood；回复前renderMoodPrompt | vitals.json与进程缓存；全局 | 规则模拟，不调用模型；不是用户实际情绪诊断。push的45秒tick有状态推进，不能只看engine/index就推断没有心跳。 |
| 自述/意图等 | index日常维护及主动链→life/curiosity/intent/reinterpret/social/self | self.json/self-lines.jsonl等；部分文件根目录写死 | 有些步骤是规则，有些调用模型；不能把这些角色自述自动提升为已核实真实经历。 |

源位置：learn.mjs:164–222、301–335、454–567；memory.mjs:64–91、105–158；memory-decay.mjs:33–105；memory-card.mjs:1949–2011；diary.mjs:182–257；persona-evolve.mjs:253–330；engine.mjs:1267–1305、1382–1469；index.js:154–245、1173–1196。

额外的明确缺口：`memoryCard.enabled`会被规范化，但已查维护/注入链没有消费它；当前卡输入的`isOwner/direct`均设false。真实有效的用户开关、主人身份、来源绑定与删除归档策略必须在适配前重新落实。此处是静态接线发现，未用真实用户数据或平台调用验证。
