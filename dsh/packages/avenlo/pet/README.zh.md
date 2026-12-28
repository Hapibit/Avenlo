---
description: "Avenlo 绑定根会话的桌面宠物，含可逆文件整理、桌面监听、主动关怀/心流保护/内态调度、个人待办、碎碎念与已确认外观成长。"
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-pet

[English](README.md) | 中文

## 概述

本文是 Host 拥有、绑定根 Session 的桌宠参考。一个 PetStore 将桌宠设定、租约、主动反馈、文件整理撤销账本与统一个人待办全部持久化于唯一的权威 `node:sqlite` WAL 数据库 `$DSH_HOME/avenlo/avenlo-core.sqlite`（优先复用 `ctx.avenloCoreDb`，取代历史 `pet.json`、`todos.json`、`todo-reminder-leases.json`、`proactive-feedback.json` 与 `organizer.sqlite`）。Client 与 Electron 适配器消费同一拥有者，不另建人格、记忆库或 Agent Loop。

## 目录

- [设置与素材](#settings-and-assets)
- [外观确认与成长](#appearance-confirmation-and-growth)
- [动作与生命周期](#actions-and-lifecycle)
- [配置](#configuration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="settings-and-assets"></a>
## 设置与素材

`profile.startupGreeting` 保留旧 `enabled` 开关，可选保存 `mode`（`off`、`display`、`speak`）与最多 20 句去重 `lines`，每句最多 240 UTF-8 字节。读取显式 `mode` 时同步归一化 `enabled`。缺少模式的旧配置仍根据 `enabled` 决定是否招呼，并由 `voiceBroadcast` 决定是否朗读。运行时招呼选择和浏览器轮换历史不增加设置修订。

桌宠状态持久化于 `$DSH_HOME/avenlo/avenlo-core.sqlite` 的 `pet_state` 单例表（保存集合修订以及各宠独立设置、已确认形态、成长阶段与 DIP 位置），同库并存 `pet_leases`、`pet_proactive_feedback`、`pet_organized_entries` 及共享的 `commitments` / `commitment_tombstones`。空库初始化禁用的默认宠；损坏的持久负载明确失败，不覆盖。动作记录、渲染就绪及碎碎念请求只在进程内，不写数据库。

数据库监听失败时，PetStore 按退避间隔尝试重开监听，尝试耗尽后改为定时刷新。锁内读取遇到短暂文件系统错误时会限次重试。数据损坏仍会报读取错误，关闭 Store 会停止监听恢复及后台刷新。

每次持久变更在 SQLite 事务内重读存储修订，核对界面展示的修订并原子提交。事务开始前取消阻止提交，提交后取消不回滚。两个 Store 不能用同一旧修订同时提交。owner Remote 认证用户身份，可执行的会话动作还须恢复并核对确切 live 根；载体就绪和用户停止请求不授予模型执行权限。

每个宠物单独保存配置的画框宽度与实际桌面位置。旧记录缺少配置宽度时沿用保存的位置宽度；用户可在设置中恢复462px默认值。原生载体按目标显示器应用百分比上限，不改写配置宽度。

owner主动查询余额时按默认模型服务商判断。`deepseek-account`复用既有账号服务，按币种合计充值和赠金；`deepseek-official`、`opencode-go`和`commandcode`使用各自已配置的Host凭据引用和固定服务商接口，其他服务商明确返回不支持。凭据不进入Remote响应。

导入只接收形象JSON和相对路径/base64素材，在自有assets目录保存不可覆盖的版本，核对摘要，并只提供当前或候选形态的已准入动作。支持本地WebM/MOV，恰有一个idle动作；存在文件和扩展名不证明已解码。不同内容不能覆盖同一版本，不接受客户端任意磁盘root或URL点播。

设置页可按清单目录导入形象文件夹，素材保留相对此目录的路径。形象库允许复用已安装版本或明确确认删除单个未占用的自定义版本。Host 在集合写锁内重新检查所有宠物的当前形象、成长映射和同机待确认的候选标记。内置素材不可删除。

<a id="appearance-confirmation-and-growth"></a>
## 外观确认与成长

换形先准备内存`pendingAppearance`并递增Host渲染代次，已提交形态继续代表上一有效版本。renderer解码后，只有精确`confirmAppearance(requestId,true,...)`才提交选择及关联成长事件；持续有效的预备租约保持代次。进入原子writer前同步复核同一pending对象、代次和预期修订，此前撤销会拒绝且不保存。writer开始后不回滚原子rename，同一事务持续阻止就绪和新动作准入，直到收口。IO期间被撤销的租约不能继承，发布新选择时另建未就绪代次。保存不证明载体已激活；Client还须发送activate并取得匹配的渲染回执。重启读取上次已确认形态。等待确认时拒绝其他持久修改，owner单独停用除外。禁用、未绑定的载体也能确认首次候选；null Session就绪不授予动作权限。

首次预置内置站立形象时，将该形象登记为阶段 1，成长仍保持关闭。集合与单宠修订均为 0 的未编辑内置宠也会登记阶段 1。已有配置缺少阶段时，用户可将当前已确认形象设为阶段 1。阶段 2 由用户选择形象后自行创建。

只有用户配置阶段、映射和成长开关。根模型可通过`avenlo_pet_grow`明确请求一个已配置阶段，不能创建XP、阶段或开启成长。成长事件按`maxGrowthEvents`有界去重，原Session仍保存请求历史。人格成长归companion，与外形阶段分开。

<a id="actions-and-lifecycle"></a>
## 动作与生命周期

工具核对实际live根Agent，拒绝子任务或失效调用。`pet_id`指定目标；仅原始宠是唯一宠物时可省略。该宠形态修订和renderer代次均就绪才受理新动作；替换请求仍以renderer真实回执为准。

owner输入直接复用已有live根会话；未激活的已有Session通过可选官方`sessionController.resolveAgent`恢复，再核对确切Session与live根身份。解析错误原样传播，准入前取消则不排队输入。激活归官方resolver，本包不创建另一AgentLoop；旧持久绑定字段不用于选择共享对话。

状态为accepted、playing、ended、failed、cancelled。取消请求只记意图；`rendererTerminalReported`区分渲染终态报告与本地命令撤销。工具返回真实回执或等待预算结束时的当前状态；受理、超时和请求取消均不代表可见完成。低层ledger保留原件superseded规则，供已获替换准入的调用方使用，playing不会提前释放活跃记录。去重只覆盖保留窗口，`maxPlaybackRecords`限制内存条数。

用户显式触发并完成的睡觉、唤醒与白饭（`baifan`）动作可更新当前所选活跃根会话的搭子模拟状态。切换会话后，桌宠桥会丢弃旧手势。桌宠核对渲染代次和动作身份，搭子按现有情绪与生理开关决定是否写入。启动、空闲动画或模型请求的白饭动作不会触发更新。

自有`avenlo-pet`域发布有界、不含路径的集合摘要；owner流分别提供集合和单宠视图，持久revision不是帧号。卸载关闭文件监听、中止操作，等待已接受的写入后释放运行态。`sendInput`以`avenlo-pet`来源向所选原根会话排队followup，不伪造用户作者；Host 侧只读纯内存服务 `ctx.avenloPetPresence`（`src/index.ts`，按 `sessionId`、`messageId`、`requestId` 零落盘核验 `isVerifiedPetMessage` 与 `verifiedPetTextForMessage`）供同级插件（`avenlo-memory`）确认真实的桌宠拥有者输入。碎碎念使用短期逐宠请求身份；隐藏、删除、取消或过期后不能发布候选。生成候选不证明原生窗口已经显示。

### 文件整理器、桌面监听与主动关怀调度

- **可逆文件整理器与自定义规则（`src/file-organizer.ts` 中的 `PetFileOrganizer`、`src/file-organizer-rules.ts`、`src/windows-known-folders.ts` 中的 `WindowsDesktopEnvironment`）**：纯 TypeScript、零 Python 的仅移动归档器，基于 `avenlo-core.sqlite` 中的 `pet_organized_entries` 可撤销账本表（取代独立 `organizer.sqlite`）将文件归档至 UTF-8 解析的 Windows `MyDocuments\Avenlo大肥鱼仓库`（回退为 `$HOME/Documents/Avenlo大肥鱼仓库`）的 16 类内置语义目录（8 KiB 头部嗅探、单文件上限 512 MiB、绝不自动删除，对未落盘的 Windows OneDrive 云占位文件执行零 `open()`/`read()` 跳过与探测失败闭锁保护，并自动跳过凭据/密钥文件、`.ssh`/`.gnupg`/`.aws`/`.kube`/`.dsh`/`.git` 与浏览器未完成下载）。目标文件系统允许设置时间戳时，跨卷移动会保留源文件的访问时间和修改时间。`file-organizer-rules.ts` 提供零 I/O、免疫 ReDoS（不从用户输入编译正则）的规则引擎（`MAX_ORGANIZE_USER_RULES = 64`），支持 `excludePatterns`、`extensionOverrides`、`keywordOverrides`、`sanitizeCategoryName` 及预演结构 `PetOrganizePreviewItem`。
- **桌面文件监听（`src/desktop-watcher.ts` 中的 `DesktopFileWatcher`）**：按需开启的顶层桌面目录监听，通过 UTF-8 `[Environment]::GetFolderPath('Desktop')` 与 UTF-16LE `User Shell Folders\Desktop` 回退解析 Windows OneDrive/KnownFolder 重定向，待新常规文件落盘稳定后分类（对 OneDrive 云占位文件仅按文件名识别、零 `open()` 触发下载），并通过只读 `IShellWindows` -> `IFolderView::GetItemPosition` 解析 Windows 桌面图标坐标。
- **双层主动关怀引擎（`src/proactive-engine.ts` 中的 `ProactiveEngine`）**：由统一的事件驱动 `AttentionArbiter`（`ctx.avenloAttentionArbiter`）驱动，以单次合并唤醒定时器取代盲目 60 秒轮询，在 `L0_CODING_FLOW` 编码心流下执行 100% 静默，并在后台 LLM 准入中硬锁 `allowReasoningModels: false`。结合 Tier A 零 Token 提醒（深夜久战催睡与超过 3 小时未互动轻戳）与 Tier B 有界 LLM 破冰（`maxTokens <= 512`、允许 `[SKIP]`、零未经请求的语音外放：每日首次打开、次日摘要续聊、深夜熬夜提醒、离开归来欢迎、专注切视频调侃、IDE-终端卡壳关怀、日程切换与日间问候）。严格遵守 4 档 `PetVibePreset`、微停顿让行、自然抖动、90 秒热聊保护、隐私盲区屏蔽及 `<10 ms` `panic-silent` 急停，并将 Pro-Memory 反馈自校准持久化于 `avenlo-core.sqlite` 的 `pet_proactive_feedback` 表，已完结一次性前瞻意图写入 `commitments` / `commitment_tombstones`。
- **心流保护与内态提醒调度（`src/flow-break.ts` 中的 `FlowBreakTracker`、`src/inner-state-notices.ts` 中的 `InnerStateNoticeScheduler`）**：`FlowBreakTracker` 是纯内存心流休息提醒追踪器，仅依据根会话时间戳与可选 `avenloDesktopPulse` 外部 IDE/文档持续专注时长（`>= 50 分钟`）触发，绝不读取对话正文、不落盘、不唤醒 TTS；`InnerStateNoticeScheduler` 依据搭子模拟生理阈值（`HUNGER_THRESHOLD = 0.56`、`THIRST_THRESHOLD = 0.55`、`SLEEPINESS_THRESHOLD = 0.72`，并尊重显式 `userSleeping`）与日记就绪信号，经由 `ctx.avenloAttentionArbiter` 的事件驱动合并唤醒（遵循 `L0_CODING_FLOW` 静默并取代盲目 60 秒轮询）弹出无声气泡。

碎碎念使用所属根会话的临时生成入口，近期文字只用于本次请求，不写入会话历史；当前长期记忆读取关闭，避免跨Host撤权后使用旧缓存。输入、取消或会话变化使候选失效。自动触发默认关闭，开启后要求模型支持临时生成：Client侧`desktop-bridge.ts`（`@deepseek-ai/dsh-client-ui-avenlo-pet`）持有可配置随机间隔定时器，并在窗口可见、未睡眠、非静默且已选定当前Session时触发请求；Host侧`pet/remote.ts`（`PetUiRemote.requestAutomaticWhisper`）核验owner权限、非静默与live根会话，`AutomaticWhisperLease`负责同机文件租约协调与单飞提交，本包不保留独立定时器调度器。

个人待办保存在 `$DSH_HOME/avenlo/avenlo-core.sqlite` 的统一 `commitments`（`kind = 'todo'`）与 `commitment_tombstones` 因果水位线表中（提醒租约存放在 `pet_leases`），由桌宠和搭子页面共用 owner 接口，同时阻止迟到写入复活已完结条目；损坏记录不会被静默覆盖。到期提醒在桌面确认显示后记录，语音只在实时通话空闲时使用已配置的阿里云 TTS，播放回执与文字显示分别判断。搭子工具直接委托该共享服务，模型侧写入仍受可信真人入口校验门控。

选择内置配图时，Host只接受已知图片名，并将其固定描述送入同一Session请求。图片名属于重试身份；renderer以对应本地图片展示生成的文字。

自动碎碎念允许模型以 `[SKIP]` 跳过。宿主在生成和发布前复核搭子的静默和主动程度。切换会话时，各存活会话保留每只宠物在本会话发布的上一句，用于生成提示和发布前的重复过滤。

<a id="configuration"></a>
## 配置

Config提供`maxPets`（1–16）、`maxSnapshotBytes`（512–16384）、素材与形象限制、成长和动作记录限制、`playbackKeepMs`和`actionWaitMs`（0–10000）。默认值与验证范围归[config.ts](src/config.ts)。工作描述过长时可在有界视图中省略，真实工作状态不变。成长不由定时器自动触发。

-----

<a id="model-experience"></a>
## 模型体验

### 当前桌宠状态

#### 模型看到什么

既有required plugin-state提供方投影不含路径的集合摘要。工具登记在live根scope，按需明确选择宠物并核对实际根身份；定义归[tools.ts](src/tools.ts)。

#### Token 影响

完整状态域受`maxSnapshotBytes`限制，动作结果作为真实回执保留在原工具历史。桌宠输入给同一Session增加有界、明确非用户来源的followup；碎碎念单独发起临时模型请求，不追加Session历史。

#### KV Cache 影响

状态变化替换本包当前上下文，可能使该变化后缀失效；工具结果和桌宠followup追加原Session历史。提供方缓存可用性不由本包保证。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 媒体解码成功需要真实renderer握手；Host文件检查不证明Windows输入、物理停止、音频或安装包行为。不可变素材没有自动垃圾回收。进程内回执与输入去重不保证跨重启恰好执行一次。

导入在Store文件锁内，只恢复受控素材根直属、保留命名为`.import-<UUID-v4>`的崩溃残留。先检查完整暂存树，拒绝符号链接和根目录未知条目，再删除普通暂存文件和空目录，不进入已发布的hash包，不清理任意用户目录。

改造来源和完整MIT许可见[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
