<div align="center">

<img src="dsh/apps/desktop/resources/icon.svg" width="84" height="84" alt="Avenlo" />

# Avenlo

**懂你、陪你，与你并肩思考的开源本地 AI 伙伴（Avenlo 2.0 · 基于 DeepSeek Harness 0.4）。**

对话、交互式图解、共编图谱与执行观测、本地私有知识库、双时态记忆、实时语音看屏与活体桌面伴侣原生贯通——所有数据留在你的硬盘，所有边界由你掌控。

**[下载 Windows 安装包 (v2.0.0)](https://github.com/Hapibit/Avenlo/releases/tag/v2.0.0)** · [宣传视频](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4) · [界面预览](#桌面界面预览) · [核心功能](#核心功能) · [从源码构建](#从源码构建) · [架构文档](dsh/docs/subsystems/avenlo-services.zh.md)

简体中文 | [English](README.en.md)

<br />

<a href="https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4">
  <img src="docs/assets/showcase-v2/promo-cover.jpg" width="100%" alt="观看 Avenlo 2.0 官方宣传片 (00:46)" />
</a>

<sub>点击封面观看 / 下载 Avenlo 2.0 官方发布宣传片（00:46 · 1080p 30fps · BT.709 · 第一视角屏内 3D 动效 × Avenlo 六大原生实机交互 × 48kHz 节拍音效混音）</sub>

</div>

---

## 桌面界面预览

<table>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/assets/showcase-v2/graph-workbench-dark.png" alt="Avenlo 2.0 边聊边画的图工作台全景架构（深色）" />
      <br />
      <sub><b>边聊边画 · 图工作台</b> · 软石墨深色主题下左侧对话、右侧实时共编全景架构与知识脉络，本地 JSON 持久化</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-v2/explain-lab-light.png" alt="对话内交互式离线图解实验台（浅色）" />
      <br />
      <sub><b>交互式离线图解实验台</b> · 对话内纯离线实时调参，直观探索复杂算法与系统原理</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-v2/knowledge-base-dark.png" alt="本地私有知识库与内置离线 OCR 引文溯源（深色）" />
      <br />
      <sub><b>本地私有知识库 · 离线 OCR</b> · 内置扫描件识别、原生目录先读与带行号页码的原页引文核验</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-v2/companion-vitals-light.png" alt="AI 搭子多彩状态、里程碑与 2D 桌宠（浅色）" />
      <br />
      <sub><b>有性格与作息的 AI 搭子</b> · 多彩生理状态、成长里程碑、日常节律与 2D 活体伴侣</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-v2/memory-control-dark.png" alt="单一 SQLite 双时态长期记忆与经验技能卡（深色）" />
      <br />
      <sub><b>双时态长期记忆与技能卡</b> · 洞悉思想演进与可复用排错步骤，敏感更新先审阅确认，随时更正或一键撤回</sub>
    </td>
  </tr>
</table>

---

## 核心功能

- **5 档思考强度与双主题工作台**：基于 `DeepSeek Harness 0.4` 提供 5 档思考强度（`Off / Low / High / XHigh / Max`）与分组模型卡管理；纯白与软石墨双主题单帧无闪烁切换，兼顾桌面端与窄屏响应式体验。

- **交互式图解实验台**：遇到难懂的算法、数据结构或系统原理，不再刷屏干讲文字，直接在对话内生成纯离线、可实时调参的交互实验，随手改变量、直观观察状态演化。

- **边聊边画的图工作台与执行观测**：对话右侧直接展开共编画布，随聊随画架构图、流程图与知识脉络，点选任意节点即可顺着上下文追问；同步提供执行图视图，清晰呈现多步工具与子任务协作轨迹。

- **本地私有知识库与离线 OCR**：拖入论文、扫描版 PDF、Office 文档、笔记或代码即可直接问答；支持先读原生目录再跳页精读、内置离线扫描件 OCR、百兆大文件流式读取、中英双语混合检索与带页码行号的原页引文核验。

- **双时态长期记忆、技能卡与 AI 搭子**：在单一本地数据库中沉淀随时间演变的记忆与可复用经验技能卡，支持「全量 / 工作 / 无痕」三层隐私隔离与冲突标疑；敏感记忆先审阅确认再保存，随时更正或一键撤回。AI 搭子拥有 7 日作息、成长里程碑与多彩状态，说话风格与相处氛围自由定制。

- **实时语音与分级看屏协助**：低延迟流式语音与文字对话无缝贯通，支持按需分级看屏感知桌面内容；在 Windows 下经你授权即可辅助操作并校验结果，自动跳过密码输入框与敏感回执，随时静音中止或一键挂断。

- **长对话稳态缓存与并行 MCP**：长会话自动卸载冗余历史图像并维持高 KV-Cache 复用，多轮推理更稳、更省；只读 MCP 工具支持并发调用与短时读缓存，写入或重连后自动失效刷新。

- **QQ 跨端伴侣、2D 活体桌宠与一键理桌**：通过 QQ 通道在手机与桌面间自然接力，严格沿用三层隐私边界；配套 2D 活体桌宠（智能避让侧栏与输入框）与一键理桌——只移动、不删除，随时一键还原。

---

## 下载安装（Windows x64 · `.msi`）

- **发布页**：[Avenlo v2.0.0 Release](https://github.com/Hapibit/Avenlo/releases/tag/v2.0.0)
- **Windows 完整版安装包**：[`Avenlo-2.0.0-win-x64.msi`](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0.0-win-x64.msi)（`444.2 MiB`，Windows Installer `.msi`，开箱即用支持本地离线解析扫描件）
  - SHA-256：`4f5e14127891c0415962f96a1332170a1059e894ca091eb7ce5918ad1fe7d019`
- **官方宣传片**：[`Avenlo-2.0-Launch-Promo.mp4`](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4)（`1080p 30fps · BT.709 · 19.5 MiB · 00:46`，第一视角屏内 3D 动效 × Avenlo 六大原生实机交互）
  - SHA-256：`9d332bc5ff50682163261c275617a698ef22aa27646f47a671f3d07ac04ffec2`
- **校验清单**：[`SHA256SUMS.txt`](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/SHA256SUMS.txt)

> 开源安装包未签名，若触发 Windows SmartScreen 提示，核对 SHA-256 一致后选择「仍要运行」即可。打开应用后在左下角「设置」中填入 DeepSeek 或阿里云百炼 API Key 即可开始使用。

---

## 从源码构建

环境要求：Node `^24.22.3 || >=26.13.1`、`pnpm@11.28.5`。

```bash
cd dsh
pnpm install --frozen-lockfile
pnpm run control-avenlo -- doctor
pnpm run build
```

详细模块接口与技术架构见 [Avenlo 服务目录](dsh/docs/subsystems/avenlo-services.zh.md) 与 [开发指南](dsh/docs/development.zh.md)。

---

## 致谢

- **Google Antigravity（反重力）** — 核心工程协作、架构设计与自动化验证驱动。
- [DeepSeek Harness (`0.4.0-alpha.1`)](https://github.com/deepseek-ai/deepseek-harness)（DSH）— 底层原生 Session 与插件架构底座。
- [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)（代码 MIT；示范角色动画遵循 CC BY-NC-SA 4.0，原作 **溟月 / 上善无形**，形象设计 **ZipZipPipe**）— 桌宠播放与待办参考及内置示范素材。
- [dsh-dafeiyu-home](dsh/packages/avenlo/companion/THIRD_PARTY_NOTICES.md)（MIT，xingzhu）— 搭子风格、情感与作息模型参考。
- [@nagi-ovo/dsh-visualize](https://github.com/Nagi-ovo/dsh-visualize)（BSD-3-Clause）— 对话内可视化卡片设计参考。
