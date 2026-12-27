---
description: "Avenlo 共享浏览器 UI 套件，提供 Mermaid 预览、SelectMenu、ActionMenu、RangeField、KaTeX 辅助、基础原语与客户端 Hook。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-kit

[English](README.md) | 中文

## 概述

本包集中承接 Avenlo 自研的浏览器端 UI 组件、Hook 与运行时工具函数，从而使上游 `@deepseek-ai/dsh-client-ui-primitives` 保持零改动。它以 `immediately: true` Web 插件行形式在 `./client` 上导出 `MermaidBlock`、`SelectMenu`、`ActionMenu`、`RangeField`、`kit-primitives`（`DisclosurePanel`、`EmptyState`、`InlineConfirmBar`、`MetricStrip`、`StatusPill`）、`renderTexToReact`、`useAnchoredPosition`、`useAbortableResource`、`isImeComposing`、`observeComposition` 及 `dynamic-rpc` 辅助函数。本包仅提供浏览器端 UI 能力，不发起模型请求。

## 目录

- [导出内容与样式约束](#exports-and-styling)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="exports-and-styling"></a>
## 导出内容与样式约束

全部运行时原语均由 `@deepseek-ai/dsh-client-ui-avenlo-kit/client` 导出，包根入口仅提供空实现的 Host `apply()`，确保源码启动的 Node Host 不会加载浏览器 CSS Modules。`MermaidBlock` 按需异步加载 `mermaid` 分片（`lib/client.*.js`），使用独立的 `MermaidBlock.module.css`，并将经安全校验的 SVG 渲染为对象 URL 图片。`renderTexToReact` 不重复导入 `katex/dist/katex.min.css`，直接复用 `@deepseek-ai/dsh-client-ui-primitives` 已加载的单份 KaTeX 样式表与字体。

共享控件与基础原语基于 `--dsw-*` 与 `--avenlo-*` 主题令牌实现 Avenlo 风格的表面与层级表现，无需改动上游基础原语包。

-----

<a id="model-experience"></a>
## 模型体验

无，本包仅为浏览器端 UI 套件，不注册任何工具、提示词段或会话事件。

#### KV Cache 影响

无；本包不组装也不发送任何模型请求。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **依赖上游 KaTeX 样式表**——`renderTexToReact` 复用 `@deepseek-ai/dsh-client-ui-primitives` 提供的全局 KaTeX 样式与字体，不重复打包第二份样式资源。
- **严格静态 Mermaid 预览**——`MermaidBlock` 仅将通过安全校验的图形输出为静态 `<img>` 对象 URL，按设计禁用外部链接、HTML 标签与交互点击绑定。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
