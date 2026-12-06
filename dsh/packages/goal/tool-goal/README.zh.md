---
description: "面向选择、组合或排查 get_goal、create_goal 与 update_goal 的用户与维护者的模型侧 goal 工具说明。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-goal

[English](README.md) | 中文

## 概述

`dsh-tool-goal` 让模型读取持久 goal，并根据人类直接请求推断用于跨轮自动续行的 goal。创建、编辑、暂停或恢复要求该直接请求出现在顶层 agent（智能体）轮次中；完成或阻塞也可以在自主 Goal Round 中执行。更新必须使用先前读取到的精确 goal id 和 revision。`resume` 会重新启用尚有剩余轮次的 active-but-disarmed 或 blocked goal，而持久的 paused goal 由用户通过 Web 或 `/goal resume` 恢复。自主阻塞要求同一条件持续达到可配置阈值，默认是连续三个 Round。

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

当模型需要自行创建和更新持久 goal 时，把 `dsh-tool-goal` 挂在 goal 服务旁边。这些工具是 goal 表面面向模型的一半；`/goal` 命令是面向人类的一半，续行驱动器在自主 Round 结束时使用同一套工具完成或阻塞 goal。

### 工具

三个工具都返回相同的紧凑 JSON——没有当前 goal 时为 `{ goal: null }`，否则返回 goal 的 id、revision、目标、phase、已开始 Round、Round 上限、可选的 blocker reason 与续行是否已启用——与 Native 调用方已经渲染的内容一致。

| 工具 | 作用 |
|---|---|
| `get_goal()` | 读取当前 goal；没有当前 goal 时返回 `null` |
| `create_goal(objective, max_goal_rounds?)` | 根据人类直接发起的顶层轮次创建一个 goal |
| `update_goal(goal_id, revision, action, objective?, max_goal_rounds?, blocked_reason?, decision_round?)` | 修改精确 goal revision，或提交 `continue`、`yield`、`wait` 决议 |

在 `update_goal` 之前调用 `get_goal`，并复制精确的 `goal_id` 与 `revision`；所有调用都互斥，因此模型排序的批次能观察到更早变更及其新 revision。替换值只属于 `edit`；`blocked_reason` 只有在 `blocked` 时才必填，并以稳定代码 `model-reported` 持久化。严格 schema 下的空字符串和零填充值视为省略，而有意义的值仍限定到各自 action。

使用 `continue`、`yield` 或 `wait` 时，将 `decision_round` 设为当前 `roundsStarted`。驱动器把决议绑定到当前活跃 Agent 和 turn；新输入会使旧决议失效。`wait` 和 `yield` 停用后续 Goal Round，不取消已运行工作，也不会对尚未启动的工作做依赖级调度。

### 配置

```yaml
- id: tool-goal
  name: '@deepseek-ai/dsh-tool-goal'
  config:
    blockedAfterConsecutiveRounds: 3
```

该值必须是正的安全整数。它既提供模型自行报告阻塞的硬下限，也决定模型指引中指明的数值。生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-goal)是每个受支持字段的穷尽式真源。

### 权限规则

工具只为活跃驱动器内、处于开放轮次中的精确活跃调用 agent 执行。`create`、`edit`、`pause` 和 `resume` 要求当前 Goal 状态对应的已准入 owner Web 消息；单独的 `user` 来源标签不够。`resume` 会在 goal 服务执行前拒绝持久的 paused goal；该状态只属于面向用户的恢复路径，所有恢复路径都要求尚有剩余轮次。`complete` 和 `blocked` 还接受由驱动器核验并提交的当前 Goal Round：自主 `blocked` 调用在已准入 Goal Round 的总数达到配置值之前会被机械拒绝；模型判断同一条件是否在连续轮次中持续，并必须在 `blocked_reason` 中说明。

成功报告 `complete` 或 `blocked` 的自主 Round 还会在该步骤后结束物理轮次，模型会收到一条结束指令，要求向用户写出最终消息。人类直接变更绝不会触发这种停止：assistant 可以确认变更，循环仍可接收并发的人类 steering（中途引导）。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释工具如何强制执行权限并渲染输出；可观察约定已在[使用本包](#use-this-package)中说明。

### 设计

- **执行时权限。** 每次调用都解析精确活跃 agent、其继承的 `AgentRegistry` initiator、running 状态与开放轮次；`create`、`edit`、`pause` 和 `resume` 还要求当前根 agent 的精确已准入 owner Web 消息。持久的 paused goal 会让 `resume` 以 `GOAL_TOOL_RESUME_PAUSED` 失败；面向用户的命令或 Web 控件拥有该转换。持久 fork 谱系不会降低已恢复根 agent 的等级；活跃 subagent 所有权会降低。
- **输入归属。** 进程内 Web 接纳证明绑定已认证浏览器 Gateway 调用、消息、轮次和当前 Goal 状态；经验证的同步工具修改可将同一请求推进到修改后的版本。单独的 `user` 来源标签不授予该权限。
- **带配置阈值的系统提示词指引。** 本包注册一个 `tool:goal` 系统提示词章节，其固定文本插入 `blockedAfterConsecutiveRounds`；同一数值是执行时对自主 `blocked` 调用强制执行的硬下限。
- **终局 Round 的结束上下文。** 成功的自主 `complete` 或 `blocked` 会延后一条 `<goal_complete>` 或 `<goal_blocked>` 结束指令，让模型在轮次结束前向用户做一次交代；人类直接变更绝不会延后该上下文。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：工具注册、配置、系统提示词章节、结果渲染 |
| [`src/authority.ts`](src/authority.ts) | 执行时权限检查与 Goal Round 接受 |
| [`src/wrapup.ts`](src/wrapup.ts) | 终局自主更新的结束消息指令 |

### 工具输出

三个工具共用一种规范输出：紧凑 JSON `{ goal: null }`，或 `{ goal: { id, revision, objective, phase, roundsStarted, maxGoalRounds, blockedReason? }, activation }`。结果中的 `activation` 是实时观察值，绝不会成为回放权限依据。UI 客户端收到纯通用卡片——`get_goal` 为 read，变更使用 other。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

这些工具是 goal 表面面向模型的一半；如需了解它们变更的状态及其所遵循的策略，请阅读以下页面。

- [goal 服务](../goal/README.zh.md)——工具变更的 goal 状态与生命周期。
- [goal 组地图](../README.zh.md)——goal 各包及其组合方式。
- [生成的工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-goal)——模型接收的精确 schema。
- [goal 工具 Agent Note](../../../.agents/notes/implemented/feature/2026-07-19-model-facing-goal-tools.zh.md)——权限拆分与 UX 决策。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示词

#### 模型看到的内容

固定 goal 策略说明何时推断跨轮自动续行意图，在重新启用前检查当前状态和剩余轮次，解释 paused goal 的恢复，并区分自主阻塞与人类直接请求。持久 paused 的 resume 会在执行时以 `GOAL_TOOL_RESUME_PAUSED` 拒绝；面向用户的 goal 控件拥有该转换。配置的阈值会插入该指引。

##### Goal 策略

```markdown
create_goal may infer goal intent from a direct human request only when the request calls for automatic cross-round continuation; ordinary multi-step requests, investigation, or delegation do not need a goal. Resume or fork disarms an active goal; read get_goal first if available before continuing or acting on it, and never resume an unrelated goal or raise max_goal_rounds without explicit user approval. paused goals cannot be resumed with update_goal — direct the user to a goal resume control when rounds remain. Mark complete only when the objective is genuinely achieved; mark autonomous blocked only after the same condition persists for at least 3 consecutive goal rounds (threshold skipped on explicit human request). Before an automatic round ends with authorized work remaining, call get_goal and submit update_goal(continue|yield|wait, decision_round=roundsStarted); an undecided goal disarms automatically and held unverified input needs owner Web approval or the UI control.
```

#### Token 影响

此插件的提示词注册位于请求范围内时，每次请求都会产生少量固定输入成本。

#### KV Cache 影响

插件范围、配置阈值和指引文本不变时，前缀保持稳定。启用、dispose（资源释放）或配置变更可能使此提示词章节的复用失效。

### 工具 schema 与结果

#### 模型看到的内容

生成的 [`get_goal`、`create_goal` 和 `update_goal` schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-goal)。成功结果是紧凑 JSON。变更会追加 goal 领域的持久 `goal/change` 事件，而不会将模型上下文加入队列。结果中的 `activation` 是实时观察值，绝不会成为回放权限依据。

#### Token 影响

固定 schema 成本，加上每次调用的一条紧凑结果。持久变更不会增加单独的模型可见上下文。

#### KV Cache 影响

schema 的定义与可见性不变时，前缀保持稳定。调用和结果会追加到可复用请求前缀之后，不会使更早条目失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明 goal 工具何时不合适或需要特别注意。它们是当前包约束，不是任务积压。

- **输入与意图限制**——需要直接输入的模型变更目前只接受 owner Web 消息；SDK、语音和桌宠输入尚未接入该证明。证明不能认证屏幕前的人，不能证明模型对请求的理解正确，也不隔离同进程恶意插件。
- **阻塞条件是否相同仍由模型判断**——运行时对自主阻塞统计已准入 Round，而不判断同一障碍是否在连续轮次中出现；独立评估器的实现暂缓。
- **不负责调度或直接面向人类呈现**——这些工具只变更状态；同会话驱动器与 `dsh-command-goal` 是同一领域的独立消费方。
- **Goal Round 权限需要驱动器**——除非续行驱动器准入 goal 来源的用户轮次，否则自主 `complete`／`blocked` 路径不会启用；只挂载这个包不会创建这些轮次。
- **提示词注册与过滤相互独立**——某个范围可能隐藏 `get_goal`、`create_goal` 或 `update_goal` 中的任意工具，却保留指引。隐藏的工具不能调用，提示词不会恢复工具可见性。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本开发备注是维护者的工作上下文，明确不具权威性。开放问题：goal 策略章节是否应与工具注册独立限定范围，避免某个范围隐藏工具却保留指引。

</details>
