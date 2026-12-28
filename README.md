<div align="center">

<img src="dsh/apps/desktop/resources/icon.svg" width="84" height="84" alt="Avenlo" />

# Avenlo

**懂你、陪你，与你并肩思考的开源本地 AI 伙伴（Avenlo 2.0 · 基于 DeepSeek Harness 0.4）。**

对话、交互式图解、共编图谱与执行观测、本地私有知识库、双时态记忆、实时语音看屏与活体桌面伴侣原生贯通——所有数据留在你的硬盘，所有边界由你掌控。

[下载 Windows 安装包 (v2.0.0)](https://github.com/Hapibit/Avenlo/releases/tag/v2.0.0) · [宣传视频](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4) · [界面预览](#桌面界面预览) · [核心功能](#核心功能) · [从源码构建](#从源码构建) · [架构文档](dsh/docs/subsystems/avenlo-services.zh.md)

简体中文 | [English](README.en.md)

<br />

<a href="https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4">
  <img src="docs/assets/showcase-v2/promo-cover.jpg" width="100%" alt="观看 Avenlo 2.0 官方宣传片 (01:03)" />
</a>

<sub>点击封面观看 / 下载 Avenlo 2.0 官方电影级发布宣传片（01:03 · 实拍硬件贴屏 × Avenlo 2.0 实机动态交互 × 中文旁白与 48kHz 录音棚混音）</sub>

</div>

---

## 桌面界面预览

<table>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/assets/showcase-v2/home-thinking-light.png" alt="Avenlo 2.0 纯白主界面、5 档推理强度卡片与 2D 活体桌宠（浅色）" />
      <br />
      <sub><b>纯白极简主界面 · 5 档推理强度卡片</b> · 支持 <code>Off / Low / High / XHigh / Max</code> 五档精确调节、分组模型直切与智能避让 2D 桌宠</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-v2/explain-lab-light.png" alt="对话内交互式图解实验台（浅色）" />
      <br />
      <sub><b>交互式图解实验台</b> · 对话内纯离线实时调参，直观探索复杂算法与系统原理</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-v2/graph-workbench-dark.png" alt="边聊边画的图工作台（深色）" />
      <br />
      <sub><b>边聊边画的图工作台</b> · 软石墨深色主题下左侧对话、右侧实时共编架构与知识脉络</sub>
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

- **5 档思考强度、分组模型卡与双主题视觉体系**：基于 `DeepSeek Harness 0.4` 提供全新 5 档思考强度（`Off / Low / High / XHigh / Max`）与分组模型卡管理；打造纯白 / 软石墨双主题视觉体系，支持单帧原子主题切换与移动端响应式适配。

- **交互式图解实验台**：遇到难懂的算法、数据结构或系统原理，不再刷屏干讲文字，直接在对话内生成纯离线、可实时调参的交互实验，随手改变量、实时看曲线与状态变化。

- **边聊边画的图工作台与执行图观测**：对话右侧直接展开共编画布，随聊随画架构图、流程图与知识脉络，点选任意节点即可顺着上下文继续追问；同步提供执行图观测视图，直观洞察多步工具链与子任务协作轨迹。

- **本地私有知识库**：论文、扫描版 PDF、Word / Excel / PPT、笔记与代码拖进来就能直接问答；支持提取原生 PDF 目录先定位章节再跳页精读、内置离线扫描件 OCR、100 MB 级大文件流式切片读取、中英双语自适应 BM25 + 向量 RRF 融合召回、并发搜索隔离与逐页引文溯源。

- **双时态长期记忆与 AI 搭子**：通过三层 `MemoryLens` 全链路隐私隔离、双时态有效时间窗、P1 工作区技术栈防火墙、SQLite 演化信念持久化、ACE 反坍塌合并策展与 2 跳依赖冲突标疑（`stale_suspect`），实现 1,000+ 活跃记忆毫秒级召回，敏感更新先审阅确认再保存、随时修改或一键撤回。AI 搭子支持 7 日作息轮换、成长里程碑、多彩状态条与统一性格/关系阶段表达，说话风格与相处氛围自由定制。

- **实时语音与 Skydive 看屏协助**：基于单模型 `qwen3.8-omni-flash` 低延迟流式语音打通文字与语音对话；支持实时看屏帧本地编码与真实视频态感知，并在 Windows 下通过 UI Automation 语义控件触发与动作后视觉/焦点双校验辅助操作，自动跳过密码控件并对回执脱敏，支持静音停任务与一键挂断。

- **长上下文护航、MCP 并行读缓存、QQ 伴侣通道与 2D 活体桌面伴侣**：默认静态冻结工具定义，结合长上下文滞回式主动图像卸载、可逆落盘微压缩与零前缀缓存失效的尾部任务锚点，最大化 KV-Cache 复用；提供 MCP 只读并行与 15s 读缓存（支持并发去重及写/重连自动失效）、无损工具参数归一化与基于当前可见工具集的限权拼写纠错。跨端 QQ 伴侣通道基于 OneBot v11、社交工具白名单与三层 `MemoryLens` 隐私隔离衔接手机与桌面；配套 2D Web/Desktop 活体桌面伴侣（智能避让侧栏与输入框）与一键理桌——只移动、不删除，随时一键还原。

---

## 下载安装（Windows x64 · `.msi`）

- **发布页**：[Avenlo v2.0.0 Release](https://github.com/Hapibit/Avenlo/releases/tag/v2.0.0)
- **Windows 完整版安装包**：[`Avenlo-2.0.0-win-x64.msi`](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0.0-win-x64.msi)（`444.2 MiB`，Windows Installer `.msi`，开箱即用支持本地离线解析扫描件）
  - SHA-256：`4f5e14127891c0415962f96a1332170a1059e894ca091eb7ce5918ad1fe7d019`
- **官方宣传片**：[`Avenlo-2.0-Launch-Promo.mp4`](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4)（`720p · 8.88 MiB · 01:03`，电影级硬件贴屏 × Avenlo 2.0 实机动态交互）
  - SHA-256：`76ed0698eaf3e40c594122ca6368c0724f188aa1a1f912455d87d3d13cc58b43`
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
