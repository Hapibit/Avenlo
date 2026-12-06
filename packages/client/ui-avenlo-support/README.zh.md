---
description: "Avenlo 本地侧栏入口菜单，提供设置、API Key 配置引导、使用帮助、离线意见反馈复制与关于 Avenlo 弹窗。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-support

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-client-ui-avenlo-support` 向 `packages/client/ui-settings` 声明的 `'settings.launcher'` 插槽注册 `SupportMenu`，以纯本地菜单替代已停用的 DeepSeek 账号入口。用户可借此打开设置面板、直达 DeepSeek 官方 API Key 配置引导、查看使用帮助、复制附带可选本机诊断信息的意见反馈，或查阅关于 Avenlo 的说明，全程不发起任何远端网络请求。

## 目录

- [侧栏入口与本地弹窗](#sidebar-launcher-and-local-dialogs)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

-----

<a id="sidebar-launcher-and-local-dialogs"></a>
## 侧栏入口与本地弹窗

`apply(ctx)` 注册 `'avenlo.support'` 中英文双语词典（以 `zh` 为键集真源，`en` 完整对齐），并将 `SupportMenu` 注入 `'settings.launcher'` 插槽。侧栏触发按钮向上弹出 `Menu`（`side="top" portal autoFocus`），依次提供 5 个菜单项：**设置**（绑定时展示 `settingsShortcut`，选择后将焦点归还触发按钮再调用 `openSettings()`）、**配置 API Key**（调用 `openOnboarding('deepseek-official')`）、**使用帮助**、**意见反馈**与**关于 Avenlo**。

使用帮助弹窗展示首次使用配置指引（含关闭弹窗并重新打开 `deepseek-official` 引导的内联按钮）、已绑定时的设置快捷键提示以及纯本地存储说明。意见反馈弹窗包含文本输入框与默认勾选的「附带诊断信息」复选框（版本、`navigator.userAgent`、屏幕尺寸与 DPR、当前语言），点击复制通过 `navigator.clipboard.writeText(...)` 写入剪贴板并以 `Toast` 反馈成败，绝不调用 `fetch` 或 `window.open`。关于弹窗展示 `Avenlo` 标题、版本号、产品定位语、DeepSeek Harness（MIT 许可）二次开发致谢与本地隐私声明。

-----

<a id="model-experience"></a>
## 模型体验

### 本地支持入口菜单

#### 模型看到什么

`SupportMenu` 仅占用浏览器壳层的 `'settings.launcher'` 插槽并渲染纯本地弹窗与剪贴板文案，不新增任何系统提示词、工具 schema 或会话事件。

#### Token 影响

对全部对话与预设均产生零 Token 开销。

#### KV Cache 影响

展开菜单、复制反馈诊断信息或浏览帮助与关于弹窗均不改写会话历史与提示词前缀。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **仅支持本地剪贴板复制反馈**——反馈正文与可选诊断信息仅复制到系统剪贴板供用户自行发送，按设计不提供自动上传接口或外链问卷跳转。
- **设置快捷键随壳层绑定展示**——使用帮助弹窗仅在设置壳层传入有效 `settingsShortcut` 时显示快捷键说明区块。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
