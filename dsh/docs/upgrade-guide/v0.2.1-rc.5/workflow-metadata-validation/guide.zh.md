---
kind: upgrade-guide
description: "工作流元数据校验、模型覆盖和子任务状态报告发生变化。"
---

# 工作流元数据、模型覆盖和子任务状态

[English](guide.md) | 中文

## 变更

当 `workflow` 工具调用的 `meta` 或 `meta.phases` 条目包含未知字段时，工具参数校验会在工作流启动前拒绝该调用。此情况下，`tool/result` 事件的 `data.error.code` 从 `META_INVALID` 变为 `INVALID_ARGS`。直接调用 `workflowEngine.start()` 时，未知元数据字段仍返回 `META_INVALID`。合法元数据仍被接受。

PTC 工作流引擎现在会在脚本显式覆盖子任务的提供方或模型前，检查调用 Session 和当前可见子代理工具的模型选择策略。此前未经授权仍被接受的覆盖现在会被拒绝；不提供覆盖时仍继承父级路由。

可获取时，前台工作流结果还包含可选的 `agentActivity`，记录脚本结束时已观察到的失败数和未完成调用数，并以独立的 `cleanupFailures` 计数宿主清理时报出的错误。面向模型的文本与后台任务详情会给出这些观察结果，或明确说明无法获取；活动计数不表明失败是否已被脚本处理，清理错误数为零也不能证明所有提供方资源均已停止。

## 迁移

1. 在 `meta` 和 `meta.phases` 中只传入已记录的字段。脚本所需的任意输入放在 `args` 中；它仍接受任意 JSON 对象字段。参见[工作流工具参考](../../../../packages/workflow/tool-workflow/README.zh.md)。
2. 如果 `tool/result` 消费方针对未知工作流元数据处理 `META_INVALID`，请同时处理 `INVALID_ARGS`。为兼容旧版本和直接调用 `workflowEngine.start()` 的错误，继续处理 `META_INVALID`。
3. 分别验证在工具调用的 `meta` 和阶段条目中添加额外字段：每次的 `tool/result` 都应包含 `INVALID_ARGS`，且不启动工作流。验证直接调用 `workflowEngine.start()` 仍返回 `META_INVALID`，再传入合法元数据和额外的 `args` 字段，确认脚本能返回该字段。
4. 结构化前台结果的消费方应接受可选的 `agentActivity` 和 `cleanupFailures` 字段；字段缺失表示未知，不能视为零。精确解析结果文本或后台任务详情的消费方也需要兼容新增说明。后台完成通知报告状态，返回值须通过 `job_output` 获取。
5. 使用 PTC 引擎并显式覆盖子任务提供方或模型前，请在当前 Session 和预设中启用模型选择并将完整路由加入允许列表。需要继承父级路由时，不传这两个覆盖字段。
