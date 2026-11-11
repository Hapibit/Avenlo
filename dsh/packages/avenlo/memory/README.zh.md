---
description: "Avenlo 的有界近期事件与经用户批准的本地长期记忆。"
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-memory

[English](README.md) | 中文

## Summary

一个 Host 插件通过 `dshHomePath` 拥有 `$DSH_HOME/avenlo/memory/memories.json` 和 `recent.json`。唯一同步 context 名为 `avenlo-memory:recent`，order 230，`required: true`、`interpolate: false`。复用既有 Session、Loop 和压缩实现，不使用 `agent/request` 预取、第二注入器、私有模型或消息格式变更。

## Ownership and writes

长期文件拥有草稿、三类记忆（`user_fact`、`ai_background`、`shared_experience`）、批准记录、事实身份及持久取代/派生失效链接。草稿不可检索，也不会自动进入近窗。更正与派生失效在该文件一起提交；删除新值不会复活旧值。近期读取在返回引用条目前检查同一份有效性真源。

`avenlo_memory_draft`、`avenlo_memory_review`、`avenlo_memory_search`、`avenlo_memory_forget`、`avenlo_recent_note` 按 live Agent 登记并随卸载清理。执行检查确切的主 Agent，子任务不自动取得记忆库。来源绑定真实所属 Session 的任务输入。reported、observed、fictional 区分表述、观察和设定；批准只授权保留，不证明内容真实。

Host 直接调用 `userQuestions.ask()` 展示精确草稿批次。一次回答可全批、全拒或批准部分，未选择项保留为草稿。无回答提供方、进入原子写阶段前取消、错误问题身份、冲突选项及自由文本自报同意均不能批准。模型参数不能提供批准结果。`MemoryHost.confirm(ids)`、`reject(ids)` 可无 Client 单测；复用已有提问 UI，不新增 Client 或远程 API。

## Recent events

调用方提供短要点，不复制会话正文。条目保留源 Session/事件位置及明确的 session/shared 范围；对当前读取者去掉仍在正文的来源，另一获准主会话可读 shared 条目。`session/event` 记录精确 compaction `shadowedSeqs`，在真实表面替换后处理已准备要点，不另生成摘要。`turn/end` 只逐出与检查硬顶。

`maxRecentItems` 默认 8，可下调至 1；`maxRecentBytes` 默认 2048 UTF-8 字节，可下调至 64。包含 XML 包装和元数据的完整 context 受限。逐出完整旧条目；单条过大时拒绝并保留原值。`writeRecent(writer, note)` 接受显式传入的仅写 `RecentWriter`，不查找隐藏单例，也不向其他包开放长期读取；后续产品组合需明确传入写能力。

## Model Experience

### Recent context and retrieval

#### What the model sees

对应 live 主 Agent 在官方 runtime-context 用户消息中收到 `<recent_memory>`；空窗口和诊断组装没有近期文本。长期内容只通过工具在批准后召回；companion 当前态由其独立包和既有 plugin-state provider 拥有。

#### Token effect

近期完整文本最多 2048 字节，这是字节界限而非 token 预留。检索默认最多 5 条、可调到 20 条批准记录。本包不自动摘要、嵌入或额外调用模型；当前为关键词/全文子串检索，语义召回仍是后续产品工作。

#### KV Cache effect

不改系统提示头。每个 Loop attempt，包括 overflow 重试，既有 runtime-context 刷新读取已提交的内存近期快照。官方压缩可以收掉旧消息，下一请求会重新投影保留要点。

## Known Limitations and Deferred Work

- JSON 全量扫描本地记录；语义嵌入、完整记忆工作台和自动巩固不在本刀。
- 写者锁与单文件原子替换保护读改写；底层工具不保证 fsync 断电持久性。跨进程写入会重读合并，但本 Host 的实时投影不是跨进程热同步协议。
- 取消会阻止排队、等锁和进入原子写之前的操作；一旦调用原子工具，仍可能完成提交，成功后发布对应已提交视图。Stop 不撤销已经记录的批准，需要明确忘记操作使保留事实失效。
- 信任已配置的问答提供方代表用户；不防御恶意 Host 代码、直接改文件或刻意配置的自动回答器。
- 失效会排除之后的库读取和引用条目，不清除历史 Session、压缩摘要或已发到远端模型的数据。
- UI、真实模型表现和安装包仍需单独验收。
