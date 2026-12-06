---
description: "Avenlo 桌面宠物设置页、浏览器悬浮载体与原生 Electron 桥接，负责形象导入、成长阶段、动作调度与会话输入。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-pet

[English](README.md) | 中文

## 概述

在设置中管理桌面宠物配置、形象、成长阶段映射与窗口偏好，并通过原生桌面桥接或页内浏览器载体投影活动桌宠。宠物实例、形象、成长映射与窗口偏好由 Host `avenloPet` 拥有；本包保留表单草稿与瞬时连接状态。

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

从设置中的「桌宠」进入。在桌面应用中启用宠物并选择或导入形象，也可添加其他宠物。普通浏览器可管理偏好并展示页内载体，实际原生窗口渲染与桌面集成需要原生载体。

启动招呼提供关闭、仅显示、显示并朗读三态，独立于碎碎念播报。最多可设置 20 句自定义台词，每句最多 240 UTF-8 字节，试听沿用当前播报音色。留空时使用按时段变化的本地台词。Client 在浏览器中保存最多 32 只桌宠各自上次的台词，不改设置修订。同一 Client 生命周期内所有桌宠共用一次启动合成机会，仅显示与试听不占用。气泡和朗读使用同一句，要求桌宠窗口可见且处于清醒状态。Client 最多等待陪伴状态 30 秒，服务缺席或重试耗尽时降级。已经确认的静默状态会持续到收到新状态解除。合成与起播分别计时，音频恢复最多等待 3 秒，开始播放后可自然结束。静默、通话、用户操作、隐藏、睡眠、关窗、切换形象或到期时按状态取消招呼。设置页显示气泡与播放结果，省略招呼文本和服务商错误。

设置草稿在保存前保留开始编辑时的修订。若其他修改导致冲突，草稿继续保留；可明确放弃草稿并加载已接收的最新设置后再编辑。

清单包含 `id`、`version`、`actions`；动作包含 `name`、`file`、`role`（`idle`、`action`、`speaking`），必须有 idle。文件名与所选视频对应。页面上传选中文件内容，不传本地磁盘根；Host 校验素材与预算。用户需具备所选素材的使用权。

导入或应用成长阶段先准备隐藏候选。原生首帧准备成功后，Host 才提交；还需匹配的激活回执才能执行动作。解码失败直接确认 Host 失败，不再次丢弃原生端已释放的候选；保存失败则丢弃已准备候选，保留原有效形态。动作受理、实际播放与终态回执分别显示，不混为完成。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

`resource.ts` 将 owner 原始 watch 帧包装为标准资源结果。`mount.ts` 注入普通回调并登记设置页，生成的 Remote 值只从 `client/index.ts` 导入。`desktop-bridge.ts` 先订阅再开窗，取消被替代的素材读取，仅转交当前代次的执行回执。

集合和单宠订阅短暂断开时按退避间隔重试，期间保留现有窗口和设置选中项。集合重试耗尽后关闭所属窗口，提供手动重试。断线时取消在途碎碎念，其订阅独立恢复。卸载时取消待执行的重试和请求，有界等待租约归还及窗口隐藏，再撤回监听。桌宠输入与语音共用交互时选定的 Session。语音、模型执行和记忆仍归各自既有的拥有者。原生页面、preload 和 IPC 校验由桌面应用负责。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

自动碎碎念和语音播报使用独立开关，勾选后立即保存。修改间隔后使用形象设置中的「保存」。动作由桌宠自身的快捷菜单提供。

- [Host 桌宠](../../avenlo/pet/README.zh.md)——拥有 `PetStore`、素材校验、成长状态、`avenlo-pet` 状态域与模型工具。
- [Slots](../../../docs/subsystems/slots.zh.md)——`settings.section` 与运行时钩子的 slot 注册机制。
- [第三方声明](THIRD_PARTY_NOTICES.md)——适配提醒策略与桌面窗口参考的 MIT 归属说明。

-----

<a id="model-experience"></a>
## 模型体验

### 设置控制与桌宠载体交互

#### 模型看到什么

本客户端 UI 自身不注册任何模型工具、系统提示词段落或 `pluginState` 状态域；`avenlo-pet` 状态域与工具由 Host `@deepseek-ai/dsh-avenlo-pet` 拥有。桌宠明确输入通过 `remote.avenloPet.sendInput` 以 `source.kind = 'avenlo-pet'` 向当前活动根会话入队后续消息，而手动或自动碎碎念请求触发 Host 瞬时生成，且仅在身份匹配且清醒的宠物窗口显示候选短句。

#### Token 影响

打开设置、预览素材与本地视频播放消耗零模型 Token。桌宠明确聊天输入会向目标根会话增加一轮用户输入消息，碎碎念请求则在会话历史之外消耗一次受 Host 上限约束的瞬时生成。

#### KV Cache 影响

客户端表单草稿与本地载体连接状态不改变模型请求前缀。已确认的设置写入仅更新 Host 的 `avenlo-pet` `runtime-context` 尾部，而明确桌宠聊天输入会像普通后续消息一样追加到会话历史尾部。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 原生窗口、透明、焦点、DPI、视频、语音、模型执行和安装资源均需真实设备验证，隔离替身测试不能证明这些行为。桌宠窗口本身没有麦克风权限。

owner 资源、控制页、桥客户端与播放器测试使用隔离资料及原生/视频替身，不能证明 Windows 透明、焦点、DPI、实际解码、音频、模型执行或安装资源。当前执行证据及剩余验收由外层 `EXECPLAN.md` 索引。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
