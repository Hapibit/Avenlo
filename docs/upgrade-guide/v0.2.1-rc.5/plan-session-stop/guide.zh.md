---
kind: upgrade-guide
description: "计划模式限制工具执行，Session 停止会报告已归属工作是否停止。"
---

# 计划模式与 Session 停止行为

[English](guide.md) | 中文

## 变更

计划模式现在会拒绝无法由已注册定义证明为只读或允许的用户交互的工具。PTC 部署在规划期间临时呈现原生工具；任意 `run_code` 与未分类工具会失败关闭。工具目录会改变，缓存前缀可能失效。守卫信任 Host 插件，不能隔离同进程恶意代码。进入规划前已运行的 PTC 程序行为仍未验证。

`session/cancel` 现在等待已确认归属的 Session 工作停止，保留排队输入，并可能报告未确认或无归属工作。同一 SessionId 的活动 Job 即使由先前的 Agent 实例持有，也在停止范围内。停止子 Session 需要其直属父级地址和可验证的存活本地 Activation。不会停止无关 Session 及无法证明归属的 Job，包括无归属 Job。

对已捕获的 Job，`isProducerReportedForStop` 必须确认原始终态 `wait()` 视图对应该 Job 和 Session，且生产方兑现了 `done`。生产方报告的 `failed` 结果也可以确认停止。`done` 拒绝、强制结算、等待超时或提供方不支持时保持未确认；缺少此能力的提供方即使返回 `completed` 或 `killed`，现在也会失败关闭。生产方兑现 `done` 是其释放声明，不构成对操作系统资源释放的独立验证。

停止回执无法证明未跟踪的子任务或已移除的未确认 Job 的状态。重用的 JobId 可能使停止事务遗漏后续工作。

## 迁移

1. 为 `ToolDefinition` 或 `defineTool` 声明 `planAccess` 前，审查可信工具的完整执行与输出路径。无法证明只读时保持未声明。需要写入或委托时，先通过计划评审或 `/plan off` 离开规划。
2. 等待 `session/cancel` 完成。`ownedStopped: true` 只确认已捕获且有归属的工作；同时检查 `unattributedActiveJobs` 和 `unconfirmedLateJobs`，并展示 `session/stop-unconfirmed` 失败。仅有 `accepted` 不代表全部工作已停止。停止存活子级时，同时传入 `sessionId` 和 `parentSessionId`；无法证明归属或完成时展示失败。
3. 验证规划中的已分类读取、未分类或写入工具，以及批准退出。验证 Session 停止时的存活子任务、已归属 Job、排队用户消息和无关 Session。
4. 自定义 `JobRegistry` 提供方须实现 `isProducerReportedForStop(waitView, jobId, ownerSessionId)`，使用原始终态 `wait()` 视图、确切 Job 执行和所属 SessionId。只确认首次结算时生产方兑现的 `done`；视图被复制或超时、身份不符、`done` 拒绝或强制结算时返回 false。不得将 Session 日志或会消耗结果的 `read()` 输出作为证明。Job 移除或 JobId 重用后仍须保留原执行身份，并验证以上场景以及生产方报告的 `completed`、`killed` 和 `failed` 结果。
