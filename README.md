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

默认核心内置本地知识库（含扫描版 PDF 离线 OCR）、边聊边画与交互图解，资料与长期记忆均存储在本地。使用云端模型回答问题时，模型会收到当前请求所需的上下文，可能包含相关资料的摘录。QQ 跨端陪伴、桌宠、实时语音与控屏为按需开启的可选能力，联网功能仅使用你各自配置的服务。

## 核心功能

- **读资料，核对引用（核心内置）。** 导入论文、扫描版 PDF、Office 文档、笔记或代码。知识库支持中英文混合检索、离线 OCR 和 PDF 原生目录。已核实的 PDF 引用可跳到原页，文本和代码的引用可预览对应行。
- **边聊边画，动手验证（核心内置）。** 在对话旁共编架构图、流程图和知识图谱，点选节点继续追问。模型生成的交互图解可在本地调参验证。
- **模型驱动本地记忆与避坑技能卡。** 长期记忆和可复用避坑技能卡保存在本机，切换任何模型都无缝延续；对话内提供透明记忆胶囊，支持一键修改、撤回或本会话忽略。
- **按需可选：语音与看屏协助。** 在文字与实时语音之间切换，按需授权看屏。Windows 上可授权 Avenlo 辅助操作，并随时静音、停止或挂断。
- **按需可选：QQ 跨端陪伴与桌宠。** 自定义搭子的性格与作息，查看成长里程碑，按需开启桌宠。在手机上用绑定的 QQ 账号和搭子私聊时，可以延续部分长期记忆。一键理桌可移动并恢复桌面文件。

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
