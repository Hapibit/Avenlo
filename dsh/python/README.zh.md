# DeepSeek Harness Python 运行时

[English](README.md) | 中文

用于以子进程方式通过 stdio 按行分隔 JSON-RPC 驱动 DeepSeek Harness 的 Python 运行时载体包。

> 说明：独立的 `python/sdk/`（`deepseek-harness-sdk`）已从本 Avenlo 工作区裁减；`python/sdk-runtime/`（`deepseek-harness-runtime-bin`）仍固定在工作区中，以保留运行时依赖闭包与打包钩子。

## 包

| 目录 | 分发名／模块 | 职责 |
|---|---|---|
| [sdk-runtime](sdk-runtime/README.zh.md) | `deepseek-harness-runtime-bin` / `deepseek_harness_runtime` | 工作区固定的内置 `dsh` CLI 可执行程序与原生伴随文件 |

## 行为

运行时载体将 `dsh` CLI（`sdk`、`sdk-minimal` 与 `web` profile 及前端产物）打包为平台可执行程序，使子进程调用方无需安装系统 Node.js。每次启动都要求显式选择 Harness home（`DSH_HOME`）；Python 绝不会静默读取 `~/.dsh`。[运行时载体参考](sdk-runtime/README.zh.md)定义了运行时选择、profile、资源下载与外部插件管理约定。

## 贡献者工作流

[Python 贡献者工作流](development.zh.md)介绍运行时产物构建、本地验证、源码模式开发和 wheel 暂存。
