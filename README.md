<div align="center">

<img src="dsh/apps/desktop/resources/icon.svg" width="84" height="84" alt="Avenlo" />

# Avenlo

**懂你、陪你，但不替你思考的开源 AI 伙伴。**

对话、共编图谱、交互实验、私有知识库与可撤销记忆原生贯通——所有数据留在你的硬盘，所有边界由你掌控。

[下载 Windows 安装包 (v1.0.0)](https://github.com/Hapibit/Avenlo/releases/tag/v1.0.0) · [宣传视频](https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0-Launch-Promo.mp4) · [界面预览](#桌面界面预览) · [核心功能](#核心功能) · [从源码构建](#从源码构建) · [架构文档](dsh/docs/subsystems/avenlo-services.zh.md)

简体中文 | [English](README.en.md)

<br />

<a href="https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0-Launch-Promo.mp4">
  <img src="dsh/docs/assets/showcase/promo-cover.jpg" width="100%" alt="观看 Avenlo 1.0 官方宣传片 (00:59)" />
</a>

<sub>点击封面观看 / 下载全新电影级官方宣传片（00:59 · AI 实拍运镜 × Windows 旗舰实机动态交互 × 中文旁白与商用配乐）</sub>

</div>

---

## 桌面界面预览

<table>
  <tr>
    <td width="50%" align="center">
      <img src="dsh/docs/assets/showcase/explain-practice-light.png" alt="交互式图解与防代写实践保护（浅色）" />
      <br />
      <sub><b>交互式图解 &amp; 实践保护</b> · 对话内直接调参理解原理，核心代码留给你亲手写</sub>
    </td>
    <td width="50%" align="center">
      <img src="dsh/docs/assets/showcase/graph-workbench-dark.png" alt="边聊边画的图工作台（深色）" />
      <br />
      <sub><b>边聊边画的图工作台</b> · 左侧对话、右侧实时共编架构与知识脉络</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="dsh/docs/assets/showcase/companion-light.png" alt="AI 搭子性格心情与生活节律（浅色）" />
      <br />
      <sub><b>有性格与作息的 AI 搭子</b> · 自由定制说话风格、相处氛围与日常节律</sub>
    </td>
    <td width="50%" align="center">
      <img src="dsh/docs/assets/showcase/memory-control-dark.png" alt="双时态长期记忆与健康控制台（深色）" />
      <br />
      <sub><b>双时态长期记忆</b> · 洞悉每一次思想演进，敏感更新先审阅确认，随时更正或一键撤回</sub>
    </td>
  </tr>
</table>

---

## 核心功能

- **交互式图解 & 防代写实践**：遇到难懂的算法或原理，不再刷屏干讲文字，直接在对话里生成纯离线可调参的交互实验；开启「实践保护」框出核心目录后，防代写硬锁与 4 阶诊断式脚手架实时协同——按卡点渐进引导、绝不替写关键代码。

- **边聊边画的图工作台**：对话右侧直接展开画布，随聊随画架构图、流程图与知识脉络；点选任意节点就能接着追问，和 AI 一起把复杂想法理顺。

- **你的本地知识库**：论文、扫描版 PDF、Word / Excel / PPT、笔记和代码拖进来就能直接问答；支持提取 PDF 原生目录先定位章节再跳页精读，内置结构化切分、中英双语自适应 BM25 + 向量 RRF 融合召回与数值/条款引文核验，每条回答都能准确回到原页出处。

- **双时态长期记忆与 AI 搭子**：记住你的习惯、项目脉络和容易遗忘的知识点；内置双时态有效时间窗、P1 工作区技术栈防火墙、SQLite 演化信念持久化、ACE 反坍塌合并策展与 2 跳依赖冲突标疑（`stale_suspect`），1,000+ 活跃记忆毫秒级精准召回且敏感更新先确认再保存，随时一键修改或撤回。AI 搭子支持 7 日多场景日常作息轮换与统一性格/关系阶段表达，说话风格与相处氛围自由定制。

- **单模型 Skydive 看屏协助与实时语音**：基于单模型 `qwen3.8-omni-flash` 与流式语音衔接文字与实时语音对话；Windows 下支持 UI Automation 语义控件触发与动作后视觉/焦点双校验，自动跳过密码控件并对回执脱敏，支持静音停任务与一键挂断。

- **全量常驻工具路由、无损长上下文压缩、QQ 分身与桌面伴侣**：默认全量常驻工具并配静态 `<tool_routing>` 路由消歧以最大化 KV-Cache 复用（`avenlo-tool-deferral` 默认 `enabled: false`）；内置可逆落盘卸载与零前缀缓存失效的尾部任务锚点，超长多轮任务高保真不失忆。跨端 QQ 伴侣通道基于 OneBot v11 与三层 `MemoryLens` 记忆隔离衔接手机与桌面；支持自定义 2D 桌面伴侣与一键理桌——只移动、不删除，随时一键还原。

---

## 下载安装（Windows x64 · `.msi`）

- **发布页**：[Avenlo v1.0.0 Release](https://github.com/Hapibit/Avenlo/releases/tag/v1.0.0)
- **Windows 完整版安装包**：[`Avenlo-1.0.0-win-x64.msi`](https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0.0-win-x64.msi)（`439.7 MiB`，Windows Installer `.msi`，开箱即用支持本地离线解析扫描件）
  - SHA-256：`8e4ea8de4e70969eb88a04c849a6d3ef00b834fd617c819038f63ac76d9c434e`
- **官方宣传片**：[`Avenlo-1.0-Launch-Promo.mp4`](https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0-Launch-Promo.mp4)（`720p · 8.31 MB · 00:59`，电影级实拍运镜 × 实机动态交互）
  - SHA-256：`8937cbc2292a38c0c102ddca9160d548d4304575f1877d3327326f002bdadeda`

> 开源安装包未签名，若触发 Windows SmartScreen 提示，核对 SHA-256 一致后选择「仍要运行」即可。打开应用后在左下角「设置」中填入 DeepSeek 或阿里云百炼 API Key 即可开始使用。

---

## 从源码构建

环境要求：Node `^22.19.0 || >=24.0.0`、`pnpm@11.28.5`。

```bash
pnpm install --frozen-lockfile
pnpm run control-avenlo -- doctor
pnpm run build
```

详细模块接口与技术架构见 [Avenlo 服务目录](dsh/docs/subsystems/avenlo-services.zh.md) 与 [开发指南](dsh/docs/development.zh.md)。

---

## 致谢

- **Google Antigravity（反重力）** — 核心工程协作、架构设计与自动化验证驱动。
- [DeepSeek Harness (`0.2.1-rc.5`)](https://github.com/deepseek-ai/deepseek-harness)（DSH）— 底层原生 Session 与插件架构底座。
- [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)（代码 MIT；示范角色动画遵循 CC BY-NC-SA 4.0，原作 **溟月 / 上善无形**，形象设计 **ZipZipPipe**）— 桌宠播放与待办参考及内置示范素材。
- [dsh-dafeiyu-home](dsh/packages/avenlo/companion/THIRD_PARTY_NOTICES.md)（MIT，xingzhu）— 搭子风格、情感与作息模型参考。
- [@nagi-ovo/dsh-visualize](https://github.com/Nagi-ovo/dsh-visualize)（BSD-3-Clause）— 对话内可视化卡片设计参考。
