# 在 Codex 云端继续 Avenlo

私有仓库：[Hapibit/Avenlo](https://github.com/Hapibit/Avenlo)。仓库包含外层产品规则、执行记录、研究资料、项目级工作流程，以及`dsh/`内完整的官方锁版源码；`dsh/`作为普通目录提交，不依赖子模块初始化。完整首批文件已于2026-11-10推送，并经GitHub API核对。

## 云端入口

1. 在Codex的Cloud入口创建或选择环境，选择`Hapibit/Avenlo`。若新私有库没有出现在列表，先给GitHub连接授权该仓库。
2. 按环境页面准备项目、检查结果并发布环境，再创建任务。上传仓库本身不代表云端环境已经创建、依赖安装完成或任务已经启动。
3. 让云端从仓库根读取[AGENTS.md](../../AGENTS.md)、[EXECPLAN.md](../../EXECPLAN.md)及[源码锁定记录](../upstream/dsh-source.json)，之后到`dsh/`核对实际开发说明和调用链。

上述入口依据[OpenAI官方云端文档](https://learn.chatgpt.com/docs/cloud)；页面和账号权限可能变化，以实际可见环境为准。

## 工程与流程

- 项目根是云端实际检出目录；文档中的`D:\project\Avenlo`和旧工作区绝对路径是本机/历史记录，云端不得照搬。
- Node源码/安装/构建工作目录为`dsh/`，不是外层资料目录。锁定Node 24作为准备方向，源码允许`^22.19.0 || >=24.0.0`，包管理器由`dsh/package.json`指定为`pnpm@11.28.5`。
- 本次没有运行安装脚本或依赖安装。云端准备应先按[dsh官方中文开发说明](../../dsh/docs/development.zh.md)核对原生工具链、所需网络和实际构建范围；不得把本文命令入口或上游声明当作构建通过。
- Superpowers专题文件位于[.agents/skills](../../.agents/skills)，来源与使用方法见[流程说明](../../.agents/README.md)。[官方技能文档](https://learn.chatgpt.com/docs/build-skills)说明仓库级技能目录的发现方式；实际发现/触发仍须在新环境核对。
- 本机保留了`dsh/.git`用于比对上游，但GitHub和云端不包含该内部元数据。云端Git仓库根为Avenlo，`git -C dsh rev-parse HEAD`也可能返回Avenlo提交；上游基线应核对锁定记录及源码子树，而非将其误判为版本升级。
- 本机Git提交/推送从外层Avenlo根执行；内层官方远端只作上游比对，不向官方仓库推送本项目。
- 全部已讨论功能仍以2026-11-15交付为目标；不自动把范围改成演示版，不把任务委派变成多套工作Loop。

云端编码/自动检查的结果与Windows桌面、麦克风/扬声器、指定声线、实际IDE观察和安装包设备验收分别记录。任何未接通的设备能力都不能因为云端检查通过而宣称可用。模型凭据在环境提供的秘密配置中管理，不写进仓库。
