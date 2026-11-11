---
description: "使用官方 Agent、上下文及工具接口的 Avenlo 私有 Host 产品包。"
kind: "package-group"
---

# Avenlo product packages

[English](README.md) | 中文

## Summary

底层生命周期和当前状态接口见 [Core](../../docs/subsystems/core.zh.md)，提示投影见 [system-prompt](../../docs/subsystems/system-prompt.zh.md)。产品本地记录及操作规则由下面各包维护。本组不增加替代 Loop、远程 API 或共享 Core 服务。

| Package | Owns |
|---|---|
| [memory](memory/README.zh.md) | 有界近期事件、批准后的长期记录与失效链接 |
| [companion](companion/README.zh.md) | 唯一人设、可编辑模拟特征及 Session 当前表达状态 |
