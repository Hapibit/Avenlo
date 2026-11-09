# Avenlo 的 Superpowers 工作流程

本目录把用户已要求的开发流程带入仓库，供云端或其他没有本机插件缓存的环境读取；不是DSH运行时插件，也没有安装模型、服务或系统依赖。

- 13项专题技能原件来自本次已启用的Superpowers `7.0.1`插件包，公开项目为[obra/superpowers](https://github.com/obra/superpowers)，MIT声明保留在[SUPERPOWERS-LICENSE](SUPERPOWERS-LICENSE)。没有从main猜测固定提交；复制文件的身份由[清单](skills-inventory.json)中的SHA-256记录。
- `verification-before-completion`采用当前已批准的精简规则，不恢复被停用的重复原版。
- 不包含已停用的`using-superpowers`通用启动路由；不修改个人全局配置。
- 云端没有插件命名空间时，`superpowers:brainstorming`对应`skills/brainstorming/SKILL.md`，其他专题同样去掉`superpowers:`前缀定位。元数据中的实际技能名保持原样。
- 仅按任务读取所需技能与引用，不把全部技能正文加载为每次前置。已有清楚授权不反复询问相同决定；安装、外部费用、数据与发布边界按根目录AGENTS执行。
- 这些文件已做复制完整性与结构检查；不把仓库中存在文件称为当前云端会话已经发现/调用成功。实际工具可用性由云端环境确认。
