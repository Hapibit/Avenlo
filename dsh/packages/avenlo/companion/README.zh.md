---
description: "Avenlo 唯一人设与有界、按 Session 隔离的模拟搭子状态。"
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-companion

[English](README.md) | 中文

## Summary

本 Host 插件通过 `dshHomePath` 拥有唯一产品人设文件 `$DSH_HOME/avenlo/companion/persona.json`。每个 live Agent 登记显式 Session scope 的 `avenlo-companion` 域及工具。不读别域、不注册记忆 context 或 system section、不调用私有模型、不写长期记忆。

## Persona and simulated state

持久记录包含用户选择的名称、基础说明、表达风格、成长启停和可编辑模拟特征。中性默认不继承参考包的粗口和关系假定。`avenlo_companion_profile_set` 改同一记录，所有当前会话取得相同有效设置；`avenlo_companion_get` 只读本包数据。

`avenlo_companion_growth` 可启停、添加、编辑、撤销模拟特征。默认关闭；默认保存 12 条、显示 8 条，通过 `maxGrowthEntries`（1–30）、`maxVisibleGrowthEntries`（1–12）配置。按置顶、权重、新近程度保留完整条目，添加时报告逐出身份。可见附录明确低于基础人设，不冒充真实经历。

`avenlo_companion_mood` 只改调用 Session 的当前模拟标签及 energy/warmth/calm 数值，不推断用户情绪、不留心情历史、不从磁盘复活旧心情。Agent/Host 卸载释放登记 fiber 和域值。人设管理检查确切 live 主 Agent，不默认委派给子任务。

`maxSnapshotBytes` 默认 16384，可下调至 512。提交人设或心情前检查含域名、Session scope 的完整序列化条目；超限保留原值，不在组装时截断。基础说明、风格和成长正文另有明确写入界限。

## Source reuse

字段规整、成长排序和心情数值更新的纯函数移植自 `dsh-dafeiyu-home@1.3.4` 的 `lib/persona.mjs`、`lib/persona-evolve.mjs`、`lib/sc/mood.mjs`，许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。未导入 IO、旧路径、ChatEngine、私有生成、关键词心情检测、自动日记或自动学习钩子，也不安装参考包运行时依赖。

## Model Experience

### Persona and current expression

#### What the model sees

既有 `plugin-state:current` provider 在 runtime-context 用户消息的 `<current_plugin_state>` 内投影本 Session 的 `avenlo-companion` 条目，包含有界人设、选中模拟附录和当前模拟心情。花括号原样保留。companion 没有自己的 context/section，官方身份与固定教学规则保持原拥有者。

#### Token effect

完整域最多 16 KiB，或配置的更小值，不代表全平面 token 已预留。没有定时器、关键词检测或后台模型自动生成特征、日记和记忆；变化来自明确逻辑工具。

#### KV Cache effect

人设与心情只改变既有 runtime-context 投影，不重建系统头，不改官方 Loop/压缩。后续请求读取最新发布的当前值。

## Known Limitations and Deferred Work

- 本刀提供 Host 工具与状态，不提供人设编辑 UI、自治成长模型、日记、语音或桌宠渲染。
- 心情是明确的短时模拟；用户批准保留虚构内容也不把它变成真实共同经历的证明。
- JSON 使用标准写者锁与原子替换；底层工具不保证 fsync 断电持久性或 Windows 仅所有者 ACL。
- 已开始原子替换的更新可能在取消后完成；发布的人设跟随实际已提交文件，Stop 不回滚该配置。
- Host 属可信代码，fiber API 不防恶意插件。真实模型行为及 Windows/Electron 交互需另验。
