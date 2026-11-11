# Avenlo

陪用户探索、实践和共同经历的个性化 AI 搭子。

## 当前状态

官方底座固定为 DSH `0.2.1-rc.5`，源码位于 [dsh/](dsh)，上游提交 `b830ec950faba0a46dda564be3e2d854afed94f1`。内核状态平面、固定教学规则及必要上下文卸载行为已完成。按用户 v5 实现的 memory、companion 两个 Host 产品包已完成本刀限定验证：真实 Session/Loop、压缩及生产 headless profile 使用模拟模型/回答器，最新版库从正式 exports 经普通 Node 导入成功。详情见 [交付摘要](EXECPLAN.md#memory-companion-v5)。批准复用已有提问界面，没有专用 Client UI，也未做真实 GUI 验收。没有启动开发服务、调用真实音频/模型或制作安装包。

全部已列参考源码与单独发布物已按用户授权保存到 [dsh-plugins/](dsh-plugins/README.md)，按项目名和同名作者区分，来源/提交/归档与校验记录集中保存。当前执行结果统一见EXECPLAN；源码下载不代表选型、安装或兼容验收。

用户已明确目标：**2026-11-15（周日，Asia/Shanghai）交付全部已讨论功能**，包括成长形态、图协作编辑和恢复，不降为演示版。完整范围、复查缺口与验收条件见EXECPLAN；当前尚没有足以证明全量工期或交付完成的实现/运行证据。

## 已确认的产品基线

- 产品名称：**Avenlo**。
- 目标底座：**DeepSeek Harness DSH `0.2.1-rc.5`**，基于官方源码改造，以 Electron 交付桌面产品；插件随包分发的具体方式待验证。
- 保留 DSH 原生对话、Composer、Session 和 Agent Loop。主 Agent 理解与管理任务，按需派子 Agent 干活。
- 逻辑模型读取官方内核插件状态平面，插件只写自己的域，不互读或互相指挥。压缩后重新投影当前状态；长期记忆、工作区知识库另由所属插件保管。目前 companion 已接自有 Session 域，其他交互入口尚未实现。
- **实时语音绑定具体会话，逻辑模型决定要说什么，语音模型执行；桌宠可直接发起该通话。**
- **知识库是工作区/文件夹级独立插件。**同一文件夹工作区内的对话使用其关联知识库；不按Session单独选库，不纳入共享上下文状态平面。资料解析、检索和引用由该插件负责。
- 支持自由探索与实践，不设置强制课程、打卡或必做学习顺序；用户决定自己实践或委托 AI 的范围，默认不擅自代写用户要练习的核心。
- 用户决定搭子的名称、人格、声音、2D 形象、表达方式、相处方式以及是否成长；调皮程度和主动程度应可分别调节，具体控件尚待设计。
- 图是核心交互能力，偏好 React Flow；图在原生对话右侧展示，节点、边和选区上下文应进入对应会话。
- 优先复用已启用的电脑观察能力，研究观察、暂时推测与主动互动的接线；截图不能自动证明程序正确或用户已掌握知识。
- 全程使用用户指定的 **Superpowers** 开发流程，依据清楚的设计、计划和验证推进；已确认决策不反复重开。

## 入口

- [Codex云端接续说明](docs/cloud/README.md)；[随仓库保存的Superpowers流程](.agents/README.md)
- [正式源码工作区](dsh)；[源码版本与校验记录](docs/upstream/dsh-source.json)
- [官方中文开发说明](dsh/docs/development.zh.md)；[官方架构说明](dsh/docs/architecture.md)；[官方中文插件入门](dsh/docs/cordis-tutorial/01-first-plugin.zh.md)
- [项目工作规则](AGENTS.md)；[完整产品要求](docs/product/requirements.md)；[候选与源码研究索引](docs/research/source-reference-index.md)
- [当前工作记录与下一步](EXECPLAN.md)
- 当前产品包：[记忆](dsh/packages/avenlo/memory/README.zh.md)、[人设与模拟状态](dsh/packages/avenlo/companion/README.zh.md)
- [DSH rc.5机制与重点插件源码研究（Terra三路）](docs/research/2026-11-10-terra-plugin-source-study.md)
- [插件、共享上下文与大肥鱼源码研究](docs/research/2026-11-09-plugin-architecture-research.md)

研究报告从桌面原件逐字归档，保留历史名称、源码引用与原工作区路径。报告中当前旧项目的 `0.1.7-rc.2`、已有实现和测试状态，**不代表 Avenlo 的运行依赖或完成状态**。本项目仍以目标 DSH `0.2.1-rc.5` 开展后续核对。

请以`D:\project\Avenlo`作为项目入口，正式源码/构建工作目录为`D:\project\Avenlo\dsh`。外层保留产品规则、计划和研究资料，内层沿用官方Git工作区与完整目录；后续直接在该源码基础上改造。源码自带MIT许可、锁文件、Electron桌面包和Windows打包入口；命令存在不代表已构建通过。

已上传到[私有仓库Hapibit/Avenlo](https://github.com/Hapibit/Avenlo)。整个Avenlo作为仓库根，`dsh/`保存实际文件，不是子模块。云端按实际检出目录定位，先读取根AGENTS/EXECPLAN，再进入`dsh/`；本机内部Git目录不会随项目上传。GitHub上传完成不代表Codex云端环境已经建立或任务已经启动。

## 待验证

实时语音、桌宠、图、知识库、交互展示和观察尚未作为产品实现；语义记忆召回、完整记忆工作台也不在当前切片。内核和当前两个 Host 包已有代码、限定测试、库构建及 headless 模拟链路证据；真实模型的人格表现、真实用户 GUI 操作、音频/设备与 Electron 安装包仍需单独验收。参考源码、研究或局部通过均不代表整套产品已交付。
