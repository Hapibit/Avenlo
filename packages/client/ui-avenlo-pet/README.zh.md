---
description: "Avenlo 桌面宠物设置页、主动关怀与文件整理控件、浏览器悬浮载体、待办提醒调度及原生 Electron 桥接。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-pet

[English](README.md) | 中文

## 概述

在设置中管理桌面宠物配置、形象、成长阶段、主动关怀档位、文件整理规则与历史及窗口偏好。通过原生 Electron 桥接或页内浏览器载体投影活动桌宠，并将每只桌宠的通话栏与按住说话严格绑定到它发起的通话。已保存实例、素材、成长映射与窗口偏好由 Host `avenloPet` 服务拥有；本包保留表单草稿、提醒调度、点击音效反馈与瞬时连接状态。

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

桌宠只显示和控制自己发起的通话。其他桌宠、主聊天和 Skydive 的通话不会触发它的通话栏。桌宠通话中的接通、静音和说话状态只在底部显示，结束或出错时通过气泡提示。按住说话始终绑定发起它的桌宠和会话。

预览下显示当前形象和成长阶段。名称、大小、位置、主动互动和朗读偏好可直接调整。展开对应行可设置边距、启动招呼、文件收纳、成长阶段、形象导入、动画和精确坐标。浏览器会标出仅桌面端生效的选项。编辑桌宠资料时，保存和放弃按钮跟随页面滚动。

启动招呼提供关闭、仅显示、显示并朗读三态，独立于碎碎念播报。最多可设置 20 句自定义台词，每句最多 240 UTF-8 字节，试听沿用当前播报音色。留空时使用按时段变化的本地台词。Client 在浏览器中保存最多 32 只桌宠各自上次的台词，不改设置修订。同一 Client 生命周期内所有桌宠共用一次启动合成机会，仅显示与试听不占用。气泡和朗读使用同一句，要求桌宠窗口可见且处于清醒状态。Client 最多等待陪伴状态 30 秒，服务缺席或重试耗尽时降级。已经确认的静默状态会持续到收到新状态解除。合成与起播分别计时，音频恢复最多等待 3 秒，开始播放后可自然结束。静默、通话、用户操作、隐藏、睡眠、关窗、切换形象或到期时按状态取消招呼。设置页显示气泡与播放结果，省略招呼文本和服务商错误。

设置草稿在保存前保留开始编辑时的修订。若其他修改导致冲突，草稿继续保留；可明确放弃草稿并加载已接收的最新设置后再编辑。

清单包含 `id`、`version`、`actions`；动作包含 `name`、`file`、`role`（`idle`、`action`、`speaking`），必须有 idle。文件名与所选视频对应。页面上传选中文件内容，不传本地磁盘根；Host 校验素材与预算。用户需具备所选素材的使用权。

导入或应用成长阶段先准备隐藏候选。原生首帧准备成功后，Host 才提交；还需匹配的激活回执才能执行动作。解码失败直接确认 Host 失败，不再次丢弃原生端已释放的候选；保存失败则丢弃已准备候选，保留原有效形态。动作受理、实际播放与终态回执分别显示，不混为完成。

### 主动关怀、文件整理界面与客户端辅助模块

台账按文件显示去向、状态和时间。打开「更多」可定位文件、重新归类或撤销收纳。撤销前可核对原路径，再确认还原。

- **`PetProactiveSection`（`src/client/PetProactiveSection.tsx`）**：管理主动搭话开关、4 档相处氛围预设（`focus-silent`、`quiet-companion`、`normal-buddy`、`chatty-clingy`）、L0 桌面伴视、桌面监听/贴边探头/窗口伴随开关、每日轮次与 Token 用量账本、语音播报、自动碎碎念间隔及按住说话快捷键。
- **`PetOrganizerLedgerSection`（`src/client/PetOrganizerLedgerSection.tsx`）**：可视化桌面文件整理历史账本，支持按状态（`all`、`moved`、`undone`）与关键字筛选，并对单条记录执行定位打开（`openOrganizedEntry`）、重新归类（`refileOrganizedEntry`）与撤销还原（`undoOrganizedEntry`）。
- **`PetOrganizerRulesSection`（`src/client/PetOrganizerRulesSection.tsx`）**：自定义整理规则编辑器（排除模式、扩展名覆写、关键词覆写，每类上限 64 条并做 Windows 安全分类名校验），配套支持最多 200 条路径的预演面板（`previewOrganizeFiles`）。
- **网页音效、待办提醒客户端与余额格式化（`web-pet-voice-pack.ts`、`todo-reminder-client.ts`、`balance-display.ts`）**：`createWebPetVoicePackPlayer` 仅在 `'tap'` 时以单例内联 `click-duck.wav`（音量 `0.5`、`100 ms` 节流）播放点击音效，其余事件静默以避免与实时 TTS 语音冲突。`todo-reminder-client.ts`（`createReminderTargets` 及基于 `TodoReminderRunner` 的 `TodoReminderClient`）追踪每宠的拥有者令牌、渲染代次、可见性与睡眠态，将到期个人待办投递给清醒桌宠窗口或允许的系统通知。`balance-display.ts`（`formatMoney`、`formatWallets`）采用纯字符串与 `BigInt` 运算（无浮点精度漂移）在 256 字符内格式化各币种余额（含充值与赠金分项）且不截断币种或金额。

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

自动碎碎念和语音播报使用独立开关，勾选后立即保存。修改间隔后点击「保存设置」。动作由桌宠自身的快捷菜单提供。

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

owner 资源、控制页、桥客户端与播放器测试使用隔离资料及原生/视频替身，不能证明 Windows 透明、焦点、DPI、实际解码、音频、模型执行或安装资源，这些能力需在真实桌面设备上另行验收。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
