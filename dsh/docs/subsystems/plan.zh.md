# 计划模式

[English](plan.md) | 中文

计划模式是 [dsh-plan-mode](../../packages/plan/plan-mode) 拥有的、记录到日志的逐 agent 协作状态（`ctx.planMode`，`PlanModeController`）：激活期间，每个模型请求包含部署指引，守卫拒绝无法证明只读或属于允许交互的工具。[沙箱模式](sandbox.zh.md)与[审批策略](approval.zh.md)分别强制限制。守卫依赖可信 Host 定义与钩子，不能隔离同进程恶意插件。该包可选，不替代 agent loop。[包 README](../../packages/plan/plan-mode/README.zh.md)负责模型体验与限制细节。

源码：[`packages/plan/plan-mode/src/index.ts`](../../packages/plan/plan-mode/src/index.ts)

## 已记录状态与恢复

`plan/mode`（`{ active: boolean }`）是仅记日志、整值替换的[会话事件](session.zh.md)：持久且可回放，绝不进入模型 transcript（文本记录）。可选注册的 `plan` 单元折叠已提交模式、命令结算结果和最近一次请求头记录的模式。`ctx.planMode` 通过 `stateOf()` 读取该状态；注册表、`plan` key 或 `turnBoundary` key 缺失时，第一次依赖它们的访问会失败。客户端只接收 `{ active, pending }`；恢复、fork 与压缩（compaction）都能从日志恢复两者。完整事件声明见[持久化日志事件目录](../persistence-catalog.zh.md)。

## 待生效选择与 pre-step 追加

没有开启轮次时，用户选择立即提交；轮次开启期间，选择保持待生效，直到下一个被接受的轮内 pre-step。选择进入计划模式时限制立即生效，待生效的退出在提交前仍受限制。选择不会强制续行。`set(agent, active)` 与 `get(agent)` 公开已选和已提交状态。

轮次开启期间，前置注册的 `agent/pre-step` 监听器先调用下游监听器，只在下游接受该步骤后追加待生效选择。追加失败时，该选择继续等待之后被接受的 pre-step。只有最后记录的请求头描述另一种状态时，用户选择才会产生通知。某轮最后一个被接受的 pre-step 之后作出的选择只存在于进程内；如果进程在另一个被接受的 pre-step 之前退出，该选择会丢失（[README 限制](../../packages/plan/plan-mode/README.zh.md#known-limitations-and-deferred-work)）。

## 配置

```ts type-equiv
/** Deployment-owned plan guidance. */
interface PlanModeConfig {
  /** Guidance rendered as the `plan:policy` prompt section while plan mode is active. */
  section: string
}
```

`section` 缺失、为空白或不是字符串，以及任何未知键，都会在插件加载时失败，而不是被忽略。计划模式激活期间，确切的 `section` 文本以 order 500 渲染为 `plan:policy` [系统提示词段落](system-prompt.zh.md)；未激活的计划模式不贡献任何文本。

## 退出工具与 `/plan` 命令

[`exit_plan_mode`](../tool-catalog.zh.md#deepseek-aidsh-plan-mode) 在未激活时仍保持注册，在计划模式之外执行会失败。计划模式中，它要求以 `#` 标题开头的完整 markdown 计划，并通过[用户交互 seam](user-questions.zh.md) 呈交评审。批准记录待生效退出，当前工具批次仍受限制。PTC 部署在规划期间呈现原生工具，退出后恢复 PTC；任意程序和未分类工具会失败关闭。放弃评审会结束当前轮次，交互通道缺失或服务重载则使调用失败，且不会离开计划模式。

当 [`ctx.commands`](commands.zh.md) 被组合时，插件注册 `/plan [off|message]`：单独的 `/plan` 选择计划模式；任何其他非空消息先选择计划模式，再通过 `agent.steer()` 提交该文本，使其在计划指引下成为下一步骤的普通已记录用户消息；确切参数 `off` 选择未激活，这还会在待生效条目被追加并对请求可见之前将其取消。

## 服务

`ctx.planMode` 拥有已记录的计划状态，在步骤开始时应用并叙述选中的状态，还拥有 `plan:policy` 段落、`/plan` 命令和稳定注册的退出工具；`get`/`set` 签名见生成的[服务目录](#ctxplanmode--planmodecontroller)。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxplanmode--planmodecontroller"></a>

### `ctx.planMode` — `PlanModeController`

`ctx.planMode`: owns logged plan state, applies and narrates selected state at step start, the `plan:policy` section, the `/plan` command, and the stable exit tool. Client carriers expose the projection's cropped `{ active, pending }` view.

```ts cordis-catalog
/**
 * Read the logged plan state and any selected state awaiting the next
 * accepted in-turn pre-step.
 *
 * @param agent The agent to read.
 * @returns Current logged state plus a pending selection, when present.
 */
get(agent: Agent): { active: boolean; pending?: boolean }

/**
 * Whether this Agent or an exact live runtime owner is in or entering plan mode.
 * @param agent The agent whose plan-mode restriction is read.
 * @returns Whether this agent or an exact live runtime owner in its chain is in or entering plan mode.
 */
isRestricted(agent: Agent): boolean

/**
 * Subscribe to runtime plan-mode transitions (parent mode switches, pending-intent
 * changes, and agent ownership creation/disposal) so control streams can push
 * derived child updates without fabricating child session events.
 *
 * @param listener - Zero-argument callback invoked synchronously after transitions.
 * @returns Unsubscribe callback.
 */
subscribe(listener: () => void): () => void

/**
 * Whether a live runtime owner ancestor (`agents.isOwnedBy`) of `agent` is
 * currently in or entering plan mode.
 *
 * @param agent - The agent whose live owning lineage is checked.
 * @returns `true` when any live owner above `agent` restricts it to plan mode.
 */
hasRestrictedOwner(agent: Agent): boolean

/**
 * Compute the live wire projection for `agent`, combining its own logged/pending
 * plan mode with any runtime-inherited restriction from live owning parent sessions
 * without mutating or fabricating events in `agent.session`.
 *
 * @param agent - Live Agent whose effective plan projection is computed.
 * @param base - Optional already-read wire projection from `sessionProjections`.
 * @returns Enriched {@link PlanProjection} carrying `effectiveActive` and `inheritedActive`.
 */
effectiveProjection(agent: Agent, base?: PlanProjection): PlanProjection

/**
 * Select whether plan mode should be active. Between turns the method
 * appends the change immediately because no in-turn pre-step will run until
 * another prompt starts a turn. The open-turn fold is the idle signal:
 * agent status stays `running` through post-turn checkpointing, when no
 * further in-turn pre-step runs. During an open turn the selection remains
 * pending until the next accepted in-turn pre-step. Repeated selection of
 * the current or already-pending state is a no-op.
 *
 * @param agent The agent to switch.
 * @param active Whether plan mode should be active.
 * @returns what happened: `committed` (logged now), `queued` (awaiting the
 * next accepted in-turn pre-step), `cancelled` (an opposite pending selection
 * was cleared; the logged state already matches), or `noop` (already in that
 * state).
 */
set(agent: Agent, active: boolean): 'committed' | 'queued' | 'cancelled' | 'noop'
```

Types: [Agent](core.zh.md)

Source: [`packages/plan/plan-mode/src/index.ts`](../../packages/plan/plan-mode/src/index.ts)
<!-- END GENERATED cordis-surface -->
