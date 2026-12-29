---
description: "采用 0.4 前侧栏标记与字标样式的 Avenlo 几何星标与字标品牌插件。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-brand

[English](README.md) | 中文

## 概述

本包为 Web 与桌面端提供自绘的 Avenlo 几何星标与字标 SVG 图形。浏览器端向 `sidebar.brand.mark`、`sidebar.brand.name` 注册 0.4 前的鱼形标记与 `Avenlo` 文字字标，不从 `ui-primitives` 导入品牌图形，也不注入 `ui-theme`；会话首页保留 `ui-conversation` 的鱼形标记与欢迎语回退。本包仅负责浏览器端品牌呈现，不产生任何模型上下文或网络请求。

## 目录

- [使用本包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

Avenlo 的 `web-app` overlay 会停用 `@deepseek-ai/dsh-client-ui-brand-official` 并挂载本包，从而让 0.4 前的 Avenlo 标记与字标独占侧栏顶部，避免 `kind: 'single'` 插槽冲突，空白会话首页仍保留鱼形标记与欢迎语回退。

`apply(ctx)` 通过 `ctx.slots.inject()` 等待侧栏插槽声明就绪后，将 `LegacySidebarBrandMark` 注册到 `sidebar.brand.mark`，并将 `LegacySidebarBrandName` 注册到 `sidebar.brand.name`。所有 SVG 均通过 `currentColor` 绘制，自动适配浅色与深色主题令牌；`AvenloBrandMark` 与 `AvenloBrandName` 仍导出供桌面 artwork 使用。

-----

<a id="model-experience"></a>
## 模型体验

无，本包仅提供浏览器端品牌呈现，没有任何内容进入模型请求。

#### KV Cache 影响

无；本包不组装也不发送任何模型请求。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **单品牌占位约束**——启用本包的部署必须停用 `@deepseek-ai/dsh-client-ui-brand-official`，以避免侧栏 `kind: 'single'` 品牌插槽冲突。
- **浏览器标题独立配置**——页面 `<title>` 由构建环境变量（`DSH_CLIENT_TITLE`）控制，不属于 UI 插槽体系。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
