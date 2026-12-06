# Avenlo 1.0

**Avenlo** 是基于 [DeepSeek Harness (`0.2.1-rc.5`)](https://github.com/deepseek-ai/deepseek-harness) 构建的开源桌面 AI 搭子。文字对话、实时语音、2D 桌宠、图工作台、本地知识库、长期记忆、屏幕观察、交互式离线讲解与自主实践全部复用原生 Session 与插件架构。

## 下载安装（Windows x64）

最新 Windows 桌面安装包已发布在 GitHub Releases：

- **发布页**：[Avenlo v1.0.0 Release](https://github.com/Hapibit/Avenlo/releases/tag/v1.0.0)
- **安装包直链**：[Avenlo-1.0-Setup.exe](https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0-Setup.exe)
- **文件大小**：`430.7 MiB`（`451,617,295` 字节，无签名 NSIS 安装包，支持自选安装目录，内置 CPU 版 PP-OCRv5 本地 PDF 识别运行时）
- **SHA-256**：`7cb2a39ce41f918b9060dddcae2da1de70039da96274841e78af00a1fc95347e`

> 首次打开若触发 Windows SmartScreen 提示，核对上述 SHA-256 一致后选择「仍要运行」即可。安装完成后可在左侧底部支持菜单中配置 DeepSeek 或阿里云百炼 API Key。

## 核心能力

| 模块 | 能力说明 | 宿主源码 (`dsh/packages/avenlo/`) | 客户端界面 (`dsh/packages/client/`) |
| --- | --- | --- | --- |
| **搭子人格与心情** | 基础人设、独立调皮/主动度、成长树、模拟心情与日常作息 | [`companion`](dsh/packages/avenlo/companion/README.zh.md) | [`ui-avenlo-memory`](dsh/packages/client/ui-avenlo-memory/README.zh.md) |
| **长期记忆（Mneme）** | 三类来源隔离、海马体线索缓冲、有界后台巩固与三域零网络隐私短路 | [`memory`](dsh/packages/avenlo/memory/README.zh.md) | [`ui-avenlo-memory`](dsh/packages/client/ui-avenlo-memory/README.zh.md) |
| **2D 桌宠与文件整理** | 多宠形象与成长、动作播报、可逆本地文件整理器（0 Token）、贴边探出与梗图气泡 | [`pet`](dsh/packages/avenlo/pet/README.zh.md) | [`ui-avenlo-pet`](dsh/packages/client/ui-avenlo-pet/README.zh.md) |
| **实时语音** | 绑定原会话的 `asr-tts` 流式口播（CosyVoice）与 `omni` 真双工语音通话 | [`voice`](dsh/packages/avenlo/voice/README.zh.md) | 原生输入栏集成 |
| **图工作台** | 右侧 React Flow 画布，支持多图切换、附件引用、版本校验与用户/AI 共编 | [`graph`](dsh/packages/avenlo/graph/README.zh.md) | [`ui-avenlo-graph`](dsh/packages/client/ui-avenlo-graph/README.zh.md) |
| **工作区知识库** | 默认内置纯本地跨平台 `node:sqlite` RAGLite（FTS5 + 向量 RRF + 内置 PP-OCRv5），另提供 `codfish` 与远端 `ragflow` 入口 | [`knowledge`](dsh/packages/avenlo/knowledge/README.zh.md) | [`ui-avenlo-knowledge`](dsh/packages/client/ui-avenlo-knowledge/README.zh.md) |
| **屏幕观察** | 按授权只读观察桌面内容，严格区分界面所见、推测与操作权限 | [`observation`](dsh/packages/avenlo/observation/README.zh.md) | [`ui-avenlo-observation`](dsh/packages/client/ui-avenlo-observation/README.zh.md) |
| **交互式离线讲解** | 在所属对话中直接生成并展示纯离线交互式图解微件 | [`explain`](dsh/packages/avenlo/explain/README.zh.md) | [`ui-avenlo-explain`](dsh/packages/client/ui-avenlo-explain/README.zh.md) |
| **自主实践防代写** | 按用户指定目录与分工边界搭建脚手架并实施主/子 Agent 继承守卫 | [`practice`](dsh/packages/avenlo/practice/README.zh.md) | 内置工具守卫 |
| **本地支持入口** | 纯本地设置、API Key 配置引导、使用帮助与离线诊断反馈复制（零外网请求） | — | [`ui-avenlo-support`](dsh/packages/client/ui-avenlo-support/README.zh.md) |

## 从源码构建与验证

全部源码与工作区配置位于 [`dsh/`](dsh/)（环境要求：Node `^22.19.0 || >=24.0.0`、`pnpm@11.28.5`）：

```bash
cd dsh
pnpm install --frozen-lockfile

# 架构、状态域隔离、@Remote 权限与文档链接门禁
pnpm run verify-avenlo-invariants

# 类型检查与单元测试
pnpm run typecheck
pnpm exec vitest run packages/avenlo/<pkg>

# 顺序构建（Windows 请勿并行执行 build:lib 与 build:web）
pnpm run build:lib
pnpm run build:web
```

更多子系统接口与开发说明见 [Avenlo 服务目录](dsh/docs/subsystems/avenlo-services.zh.md) 与 [DSH 中文开发说明](dsh/docs/development.zh.md)。
