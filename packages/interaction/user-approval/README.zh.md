---
description: "与通道无关的审批 seam，支持一次性批准、会话级内存授权与拒绝反馈；供组合应答者、设置策略或排查以拒绝方式关闭的权限决定的用户与维护者阅读。"
kind: "package-reference"
---

# @deepseek-ai/dsh-user-approval

[English](README.md) | 中文

## 概述

使用本包可要求敏感工具操作在继续前取得明确决定。`ask` 策略将每个请求发送给部署中的人类或机器应答者；`never` 则直接拒绝，不发出提示。应答者缺失或失败时返回 `unavailable`，使操作以拒绝方式关闭。应答者可授予单次许可（`allowed-once`）、在当前会话内存中放行匹配请求（`allowed-session`），或在拒绝时附带转发给模型的可选用户 `feedback`。每个请求与结果都会记录在发起请求的会话审计日志中。模型会看到最终工具结果、当前策略以及注入的拒绝反馈，但不会看到人类权限 UI 或审计事件。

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

当敏感工具操作应当暂停等待人或机器的决定、而非无条件执行时，组合此服务。工具流水线与沙箱 bash 工具会通过此 seam 路由 `ask` 决定，并在该 seam 缺失时以拒绝方式关闭，因此交互式部署至少应组合一个应答者。

### 组合应答者

应答者是 `approval/request` waterfall（瀑布式事件）监听器，返回 `ApprovalResponse`（`ApprovalOutcome | 'allowed-session' | ApprovalDecisionPayload`）即为所负责的 agent（智能体）作答，否则调用 `next()` 委托。`ApprovalDecisionPayload` 支持 `{ outcome: 'allowed-once' }`、`{ outcome: 'allowed-session' }` 与 `{ outcome: 'rejected', feedback?: string }`。返回 `'allowed-session'`（或 `{ outcome: 'allowed-session' }`）会将本次调用结算为 `'allowed-once'`，并把规范化后的工具／命令作用域键缓存进服务的内存 `sessionGrants`（`WeakMap<Session, Set<string>>`），使同一存活会话中后续匹配的请求无需再次提示（高风险命令、破坏性子命令和复合 shell 表达式仅精确匹配；常规命令或带子命令的 CLI 按前缀泛化，同时保留沙箱升权模式）。限定到 agent 的监听器只接收该 agent 的请求，且每项部署应组合一个最终应答者——同级监听器的顺序不是策略优先级机制。没有最终应答者时，请求解析为 `unavailable` 并以拒绝方式关闭；服务自身绝不会提示人类。

### 设置策略

有效策略取会话中已设置的策略，并回退到配置的默认值。`ask`（默认）委托给已组合的应答者；`never` 在交互式分发之前确定性地拒绝每个请求——这是 CI 与无人值守运行采用的严格无头模式。

```yaml
- name: '@deepseek-ai/dsh-user-approval'
  config:
    policy: ask
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `policy` | `ask` | 没有 `approval/policy` 覆盖的会话的默认策略 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-user-approval)是每个受支持字段及其 JSDoc 的穷尽式真源。`setPolicy(agent, policy)` 切换运行中的 agent 的策略，在切至 `never` 时清除其内存 `sessionGrants`，并为它的下一个模型步骤排队一条「由用户更改」消息；`clearSessionGrants(session)` 在不改变策略的情况下显式清空单个会话的临时内存白名单；`setApprovalPolicy(session, policy)` 是会话初始化使用的直接持久写入路径。

### 请求决定

`request(req)` 指名 agent、工具、原因、可选的调用 id，以及一个中止信号。可选的 `displayReason` 提供本地化展示文案，不改写日志中的原因。它要求当前处于尚未结束的轮次中：空闲或在轮次之间调用会在审计前抛出异常。中止会撤回问题——请求以 `cancelled` 结算，迟到的回答被丢弃。记录的 `approval/decided` 审计事件在会话级授权或缓存命中时携带可选 `scope: 'session'`，在拒绝附带指导时携带去除首尾空白的可选 `feedback`。当拒绝包含非空 `feedback` 时，`request()` 会注入一条带来源的用户消息（`source: { kind: 'user-approval' }`）将指导转发给模型。若任一审计事件在提交前失败，请求会被拒绝，而不会返回一项未记录的决定。

### 模型与用户看到什么

模型会看到发起请求的消费方最终给出的工具结果——允许、拒绝、取消或不可用——以及运行时上下文快照中的当前策略和作为带来源用户消息注入的拒绝 `feedback`（`The user rejected tool "<toolName>" with the following guidance: <feedback>`）；审计事件与面向人类的权限 UI 不属于模型上下文。`never` 切换会以一条带来源的用户消息告知模型，两种策略都会把各自的完整当前含义贡献给快照。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

可观察行为已在[使用本包](#use-this-package)中说明；本节解释分发、策略执行与审计路径。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `ApprovalService`：请求分发、内存 `sessionGrants` / `clearSessionGrants()`、拒绝反馈注入、策略折叠与写入路径、运行时上下文贡献 |
| [`src/types.ts`](src/types.ts) | `ApprovalRequestId` brand、`ApprovalOutcome`、`ApprovalDecisionPayload`、`ApprovalResponse` 与审计事件载荷（`scope`、`feedback`） |

### 分发

`decide()` 在让应答者 waterfall 与请求信号赛跑之前，先检查取消状态、确定性 `never` 策略以及当前会话的内存 `sessionGrants`。它会隔离所有应答者故障：抛出异常的监听器会使问题以 `unavailable` 关闭，不属于结果词汇的异常返回值会由 `normalizeResponse()` 规范化为 `unavailable`。`never` 策略在服务内部、waterfall 分发与会话授权查询之前执行，因此之后以 `prepend` 注册的监听器也无法绕过确定性的拒绝。请求必须处于未结束的轮次内，因为轮次是持久日志的提交／回放边界——轮次之间的裸事件与崩溃尾部无法区分。

### 策略与运行时上下文快照

系统提示词贡献 `approval:policy` 在保留历史之后陈述有效策略的完整当前含义——`ask` 及其以拒绝方式关闭的后果，或 `never` 及其非升权后果——因此切换策略会追加一份新的完整快照，而不会改写稳定的请求头。`setPolicy()` 还会注入一条带来源的用户消息，为下一步宣布变更（切至 `never` 时同时清空 `sessionGrants`）。

### 审计

`request()` 先追加携带请求身份与工具的 `approval/asked`，再追加携带最终 `outcome` 以及可选 `scope: 'session'` 与 `feedback` 的 `approval/decided`；确切追加字段见 [`src/index.ts`](src/index.ts)。两者都只写入日志。当 `outcome === 'rejected'` 且存在非空 `feedback` 时，`request()` 还会调用 `req.agent.inject(...)` 写入一条 `user-approval` 消息，让模型在下一步收到拒绝指导。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从审批词汇逐步进入消费方与设计依据。

- [审批子系统参考](../../../docs/subsystems/approval.zh.md)——共享的请求／结果词汇与 `ctx.approval` 的 Cordis 接口面。
- 审批 seam Agent Note——该 seam 的设计依据。
- [沙箱 参考](../../shell/tool-bash/README.zh.md)——沙箱 bash 工具如何为升权重试消费审批。
- [交互组映射](../README.zh.md)——相邻的权限预设与问答包。

-----

<a id="model-experience"></a>
## 模型体验

### 当前审批策略上下文

#### 模型看到的内容

首次请求与有效策略每次变化时，都会在保留的历史后追加一份完整运行时上下文快照。在 `ask` 下，审批上下文内容会说明系统可以咨询已配置的应答者，缺少可用应答者时则以拒绝方式关闭。在 `never` 下，它会说明确定性的拒绝与非升权后果。未变化的请求会保留先前快照，不增加另一条消息。

##### Ask 策略贡献

```markdown
Approval policy: ask. Operations that require approval may ask through the configured answerers; without an available answerer, the request fails closed.
```

##### Never 策略贡献

```markdown
Approval prompts are disabled in this session: actions that require approval are rejected automatically — do not request sandbox escalation (do not set `sandbox_permissions`).
```

#### Token 影响

首次请求和策略实际变化时增加一条简洁的上下文消息；未变化的请求不增加重复的策略 token。

#### KV Cache 影响

在保留的历史之后仅追加。`ask`／`never` 切换会保留稳定的系统与对话前缀，而不会改写第一条 wire 消息。

### 工具结果

#### 模型看到的内容

`approval/asked` 和 `approval/decided` 只写入日志。模型会看到发起请求的消费方最终给出的允许、拒绝、取消或不可用工具结果，以及在拒绝携带非空 `feedback` 时注入的一条 `user-approval` 用户消息；面向人类的权限 UI 不属于上下文。

#### Token 影响

不会产生重复的审计 token。拒绝可能以一条简短且会保留的错误信息替换正常工具结果，并在提供用户反馈时追加一条简洁的 `user-approval` 指导消息，而允许会保留消费方的普通结果。

#### KV Cache 影响

仅追加；新出现的可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明该 seam 不适用的场景，以及组合时需要特别注意的场景。它们是当前包约束，不是通用权限对比。

- **请求只在尚未结束的轮次内有效**：在空闲时或轮次之间发起调用，会在审计前抛出异常；持久化的轮次外审批工作流仍属延期工作。
- **会话级授权仅存于内存且不持久化**：`'allowed-session'` 将规范化后的工具／命令键缓存在按 `Session` 区分的 `WeakMap`（`sessionGrants`）中，可通过 `clearSessionGrants(session)` 或切至 `'never'` 策略清除；不存在跨重启或重新加载的持久 `allow-always` 规则存储，会话策略仍只有 `ask`／`never`。
- **请求不携带工具参数**：应答者会看到工具名称、原因和可选调用 id（服务在派生会话授权作用域键时会在内部按 `callId` 查找会话日志中对应的 `tool/call` 事件）；ACP（Agent Client Protocol）机器通道要求调用 id，并会委托不含 id 的请求。
- **没有内置应答者**：无头或组合不完整的部署会返回 `unavailable` 并以拒绝方式关闭；服务自身绝不会提示人类。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
