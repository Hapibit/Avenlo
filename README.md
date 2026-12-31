<div align="center">

<img src="apps/desktop/resources/icon.svg" width="84" height="84" alt="Avenlo" />

# Avenlo

**把资料、对话和桌面操作放进同一个 AI 工作台。**

Avenlo 是开源桌面 AI 助手。把论文和扫描件拖入知识库，边聊边画流程图，或在需要时用语音请它看屏协助。

**[下载 Windows x64](https://github.com/Hapibit/Avenlo/releases/latest)** · [观看演示](#演示) · [核心功能](#核心功能) · [源码导航](docs/source.zh.md) · [从源码构建](#从源码构建) · [English](README.en.md)

</div>

## 安装

1. 打开 [最新发布页](https://github.com/Hapibit/Avenlo/releases/latest)，在 **Assets** 中下载 Windows x64 安装包。选择 `*-Setup.exe` 可在首页点击「选择安装位置」。若该版本只提供 `.msi`，首次安装时可选「所有用户」后更改目录。完整版包含扫描版 PDF 的离线 OCR。
2. 下载同一版本中列有该安装包的 SHA-256 清单。在下载目录打开 PowerShell，用 `Get-FileHash -Algorithm SHA256 .\实际安装包文件名` 核对哈希，一致后运行安装包。未签名版本可能触发 Windows SmartScreen 提示。
3. 打开 Avenlo，在「设置」中任选一家模型厂商即可开始：DeepSeek、OpenAI、Anthropic、Gemini、阿里云百炼、智谱 GLM、本地 Ollama（免 Key）或自定义 OpenAI 兼容端点。

默认桌面安装包与核心工作台全部内置挂载（无需另行下载插件），用不用由你在应用内自行开关：包含本地知识库（内置 CPU 离线 PP-OCRv5 与中文向量模型 `bge-small-zh-v1.5`）、个性化学习工作台、边聊边画与交互图解、长期记忆、搭子、全部 115 个桌宠 `.webm` 动作（内置示范动画遵循 CC BY-NC-SA 4.0 非商用许可，详见致谢）、实时语音、Skydive 看屏（控屏默认关闭 `enableControl: false` 且高危操作强制二次确认）、QQ 跨端陪伴及 `.blockmap` 增量自动更新。资料与长期记忆均存储在本地；使用云端模型回答问题时，模型会收到当前请求所需的上下文，可能包含相关资料的摘录；联网功能仅使用你各自配置的服务。

## 核心功能

- **读资料，核对引用（默认内置）。** 导入论文、扫描版 PDF、Office 文档、笔记或代码。知识库支持中英文混合检索、内置 CPU 离线 PP-OCRv5、本地中文向量模型 `bge-small-zh-v1.5` 与 PDF 原生目录。全局原文引用预览弹窗可从任意主面板跳到 PDF 原页或预览文本与代码对应行，并支持一键「加入学习复习」。
- **边聊边画，动手验证（默认内置）。** 在对话旁共编架构图、流程图和知识图谱，点选节点继续追问。模型生成的交互图解可在本地调参验证。
- **模型驱动本地记忆与避坑技能卡（默认内置）。** 长期记忆和可复用避坑技能卡保存在本机，切换任何模型都无缝延续；通过右侧会话汇总卡「记忆」入口与记忆簿弹窗实时查看本轮召回/写入条数，支持一键查看、修改与撤销（底栏不重复挂载胶囊）。
- **个性化学习助手（独立「学习」工作台，默认内置）。** 提供关闭 / 温柔脚手架 / 严格苏格拉底三档伴学模式（默认温柔脚手架并带逃生舱）、FSRS-6 间隔复习卡片与错因本，打通 **学习 ↔ 记忆 ↔ 知识库** 三向双向直达（任意主面板点引用直达原文并可一键加入学习复习），并在 QQ 主人私聊支持 `/复习`（或 `/复测`、`/study`）微复测。
- **语音与看屏协助（内置挂载，按需开启）。** 在文字与实时语音之间切换，按需授权看屏。Windows 上控屏默认关闭（`enableControl: false`），开启后高危操作仍强制二次确认，并可随时静音、停止或挂断。
- **QQ 跨端陪伴与桌宠（内置挂载，按需开启）。** 自定义搭子的性格与作息，查看成长里程碑，按需开启内置全部 115 个 `.webm` 动作的桌宠（示范动画采用 CC BY-NC-SA 4.0 非商用许可）。在手机上用绑定的 QQ 主人账号私聊搭子时，可延续部分长期记忆并使用 `/复习` 微复测；一键理桌可移动并恢复桌面文件。

## 演示

<a href="https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4"><img src="docs/assets/showcase-v2/promo-cover.jpg" width="100%" alt="观看 Avenlo 2.0 桌面演示，时长 46 秒" /></a>

<details>
  <summary>Avenlo 2.0 界面截图</summary>
  <p><img src="docs/assets/showcase-v2/graph-workbench-dark.png" width="100%" alt="对话旁的图工作台" /></p>
  <p><img src="docs/assets/showcase-v2/explain-lab-light.png" width="49%" alt="可调参数的交互图解" /> <img src="docs/assets/showcase-v2/knowledge-base-dark.png" width="49%" alt="知识库与原文引用" /></p>
  <p><img src="docs/assets/showcase-v2/companion-vitals-light.png" width="49%" alt="搭子的状态、成长里程碑和桌宠" /> <img src="docs/assets/showcase-v2/memory-control-dark.png" width="49%" alt="长期记忆与技能卡" /></p>
</details>

<a id="run-from-source"></a>

## 从源码构建

环境要求：Node `^24.22.3 || >=26.13.1`、`pnpm@11.28.5`。

```bash
pnpm install --frozen-lockfile
pnpm run control-avenlo -- doctor
pnpm run build
pnpm run start:desktop
```

Avenlo 基于 DeepSeek Harness 的会话运行时与 Cordis 插件架构。服务目录收录记忆、伴侣、知识库和桌面协助等模块的接口。

[服务目录](docs/subsystems/avenlo-services.zh.md) · [整体架构](docs/architecture.zh.md) · [开发指南](docs/development.zh.md) · [桌面打包](apps/desktop/packaging/README.zh.md)

## 致谢

- 感谢 **Google Antigravity（反重力）** 协作开发、架构设计与自动化验证。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供会话运行时与插件架构。
- [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 提供桌宠播放与提醒功能参考，代码采用 MIT 许可。内置示范角色动画采用 CC BY-NC-SA 4.0，原作 **溟月 / 上善无形**，形象设计 **ZipZipPipe**。
- [dsh-dafeiyu-home](packages/avenlo/companion/THIRD_PARTY_NOTICES.md)（MIT，作者 xingzhu）为搭子风格、情感和作息提供参考。
- [dsh-visualize](https://github.com/Nagi-ovo/dsh-visualize)（BSD-3-Clause）为对话内的可视化卡片提供设计参考。
