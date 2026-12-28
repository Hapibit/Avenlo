/** Supported UI languages for the QQ Companion workbench. */
export type QqLocale = 'zh' | 'en'

/** Locale-key error codes matching `verify-client-ui-i18n` `LOCALE_KEY` syntax. */
export type QqFieldErrorKey =
  | 'qq.err.ws_scheme'
  | 'qq.err.ws_invalid'
  | 'qq.err.bot_qq'
  | 'qq.err.owner_qq'
  | 'qq.err.voice_id'
  | 'qq.err.speech_rate'
  | 'qq.err.surf_frame_count'
  | 'qq.err.proactive_min_interval'
  | 'qq.err.proactive_quiet_hour'
  | 'qq.err.proactive_threshold'
  | 'qq.err.proactive_rate'

const ERROR_MESSAGES: Readonly<Record<QqLocale, Readonly<Record<string, string>>>> = {
  zh: {
    'qq.err.ws_scheme': '连接地址需要以 ws:// 或 wss:// 开头',
    'qq.err.ws_invalid': '连接地址格式不正确',
    'qq.err.bot_qq': '小号 QQ 号需为 5–19 位数字',
    'qq.err.owner_qq': '你的 QQ 号需为 5–19 位数字',
    'qq.err.voice_id': '音色不能为空，且不超过 64 个字符',
    'qq.err.speech_rate': '语速需在 0.75–1.50 之间',
    'qq.err.plugin_disabled': 'QQ 分身服务尚未启用',
    'qq.err.host_rpc': '操作失败，请稍后重试',
    'qq.err.invalid_reply': '服务返回异常，请刷新重试',
    'qq.err.transport': '本地连接中断，请重试',
    'qq.err.load_failed': '读取设置失败，请重试',
    'qq.err.login_load_failed': '读取 QQ 登录状态失败',
    'qq.err.login_action_failed': 'QQ 登录操作未能完成',
    'qq.err.poll_stopped': '状态同步多次失败，已暂停自动刷新，请手动重试',
    'qq.err.sticker_too_large': '图片超过 8 MB 限制，请换一张小一点的图片',
    'qq.err.sticker_unsupported_type': '仅支持 PNG、JPG、GIF、WebP 格式的图片',
    'qq.err.sticker_empty_file': '图片文件内容为空，请重新选择',
    'qq.err.sticker_read_failed': '读取图片文件失败，请重试',
    'qq.err.sticker_upload_failed': '上传表情包失败，请重试',
    'qq.err.sticker_caption_required': '请填写表情包备注后再保存',
    'qq.err.sticker_update_failed': '保存表情包信息失败，请重试',
    'qq.err.local_import_empty': '请输入本地连接服务安装包（.zip）或解压目录路径',
    'qq.err.local_import_failed': '导入本地连接服务失败，请检查路径或安装包完整性',
    'qq.err.surf_disabled': '闲时看视频尚未开启，可直接在上方勾选「开启闲时看视频」',
    'qq.err.surf_silent_active': '免打扰模式已开启，已暂停主动看视频',
    'qq.err.surf_unavailable': '当前无法触发看视频，请稍后重试',
    'qq.err.surf_trigger_failed': '本次逛视频未能完成，请稍后重试',
    'qq.err.surf_frame_count': '每次查看画面数需在 0–8 张之间',
    'qq.err.proactive_min_interval': '最短间隔需在 15–720 分钟之间',
    'qq.err.proactive_quiet_hour': '安静免打扰时间需在 0–23 点之间',
    'qq.err.proactive_threshold': '主动找你聊的频率需在 50–99 之间',
    'qq.err.proactive_rate': '久未联系的想念速度需在 0.2–2.5/分之间',
    'qq.err.proactive_trigger_failed': '触发主动找我失败，请稍后重试',
    'qq.err.owner_agent_cancel_failed': '取消电脑任务失败，请稍后重试',
    'Owner agent mode must be off, explicit, or auto.': '远程干活模式选项无效，请重新选择',
    'Invalid target desktop session ID.': '目标桌面会话 ID 格式无效，请重新选择',
    'Owner agent bridge unavailable.': '远程干活桥接服务暂不可用，请稍后重试',
    'qq.err.memories_load_failed': '读取 QQ 记忆失败，请稍后重试',
    'qq.err.memories_delete_failed': '删除 QQ 记忆失败，请稍后重试',
    'qq.err.memories_extract_failed': '提炼 QQ 记忆失败，请稍后重试',
    'qq.err.chat_load_failed': '读取 QQ 会话列表失败，请稍后重试',
    'qq.err.chat_messages_failed': '读取聊天记录失败，请稍后重试',
    'qq.err.chat_sync_failed': '同步好友与群聊失败，请确认 QQ 已连接',
    'qq.err.chat_send_failed': '发送 QQ 消息失败，请确认连接状态后重试',
    'qq.err.chat_trust_failed': '更新联系人信任状态失败，请重试',
    'qq.err.chat_nudge_failed': '发送测试推送失败，请重试',
    'qq.err.chat_gateway_disconnected': 'QQ 网关未连接，无法发送消息',
    gateway_disconnected: 'QQ 网关未连接，请先在「连接与设置」中完成扫码登录',
    'QQ gateway is not connected.': 'QQ 网关未连接，请先在「连接与设置」中完成扫码登录',
    'OneBot gateway is not connected.': 'QQ 网关未连接，请先在「连接与设置」中完成扫码登录',
    'OneBot not connected.': 'QQ 网关未连接，请先在「连接与设置」中完成扫码登录',
    'Target is blocked.': '该联系人或群聊已被屏蔽，已取消发送',
    'Recipient is blocked.': '该联系人或群聊已被屏蔽，已取消发送',
    'Target contact or group is blocked.': '该联系人或群聊已被屏蔽，已取消发送',
    'Contact or group is blocked.': '该联系人或群聊已被屏蔽，已取消发送',
    'Panic silent is active; outbound QQ sends are blocked.': '当前处于免打扰状态，已暂停发送 QQ 消息',
    'Invalid contact scopeKey (owner_main cannot be modified).': '主人身份会话的信任状态不可修改',
    'Invalid trustStatus.': '联系人信任状态无效',
    'Invalid manual QQ message payload.': '发送消息参数有误，请检查后重试',
    'Message text must not be empty.': '请输入要发送的消息内容',
    'Message text is required.': '请输入要发送的消息内容',
    'Message text cannot be empty.': '请输入要发送的消息内容',
    'Owner QQ is not configured.': '还没有填写你的 QQ 号，请先在「连接与设置」中填写并保存',
    'Do Not Disturb is active.': '当前处于免打扰状态，已暂停发送',
    LOCAL_PATH_EMPTY: '请输入本地连接服务安装包（.zip）或解压目录路径',
    LOCAL_PATH_UNSAFE: '路径格式不受支持，请填写本机常规文件夹或压缩包的完整路径',
    LOCAL_PATH_NOT_FOUND: '未找到指定的本地文件或目录，请确认路径正确',
    INVALID_ZIP_MAGIC: '所选文件不是有效的 ZIP 压缩包，请确认下载完整',
    INVALID_NAPCAT_LAYOUT: '未在安装包或目录中找到本地连接服务启动文件，请确认安装包完整',
    UNSAFE_SYMLINK: '出于安全限制，不支持导入包含符号链接的路径或目录',
    ZIP_BOMB_LIMIT: '压缩包内容过大或文件数量超出安全上限，已取消导入',
    platform_risk_backoff_active: '平台触发风控冷却中，暂时跳过',
    daily_surf_token_budget_exhausted: '今日看视频额度已用完',
    already_running: '正在看视频中，请稍候',
    surfed_popular_bilibili: '已逛完 B 站热门',
    surfed_trending_douyin: '已逛完抖音热榜',
    no_unseen_popular_video: '热门列表暂时没有还没看过的新视频',
    no_unseen_douyin_trend: '抖音热榜暂时没有还没看过的新话题',
    invalid_popular_response: 'B 站返回数据格式异常',
    douyin_anticrawl_blocked: '抖音触发反爬验证或风控拦截，暂时无法抓取热榜；把抖音链接发到聊天里也能看',
    douyin_unavailable: '抖音热榜服务暂时不可用，请稍后重试或发送抖音链接到聊天中',
    invalid_douyin_response: '抖音返回数据格式异常，请稍后重试',
    douyin_fetch_failed: '请求抖音失败，请检查网络连接',
    surf_disabled: '闲时看视频尚未开启，可直接在上方勾选「开启闲时看视频」',
    silent_latch_active: '免打扰模式已开启，已暂停主动看视频',
    invalid_surf_platform: '不支持的视频平台选项',
    'Invalid surf frame count.': '每次查看画面数需在 0–8 张之间',
    'Invalid surf platform.': '不支持的视频平台选项',
    runtime_disposed: 'QQ 分身服务正在关闭',
    'qq-running': '检测到电脑上的 QQ 正在运行，需先关闭后再继续',
    'uac-required': '启动本地连接服务需要系统权限确认，请在弹窗中允许后重试',
    'need-provision': '请先完成本地连接服务安装',
    'unsupported-platform': '自动安装仅支持 Windows，请展开高级设置连接已有的本地连接服务',
    'kill-qq-failed': '未能关闭本机 QQ，请手动退出桌面 QQ 后重试',
    'start-failed': '本地连接服务启动失败，请重试或检查高级设置',
    'install-failed': '本地连接服务安装未完成，请检查网络或切换下载镜像后重试',
    'stop-failed': '停止本地连接服务时出现异常，请稍后重试',
    'switch-failed': '切换账号未完成，请刷新二维码后重试',
    SAFETY_REQUIRED: '请先勾选确认使用专用 QQ 小号',
    'Safety acknowledgement required.': '请先勾选确认使用专用 QQ 小号',
    UNAVAILABLE: 'QQ 分身服务暂时不可用',
    UNAUTHORIZED: '需要主人身份验证后才能执行此操作',
    VALIDATION_ERROR: '部分填写内容有误，请检查后重试',
    MISSING_API_KEY: '当前声音来源尚未填写 API Key',
    NOT_FOUND: '未找到对应内容，可能已被删除',
    FORBIDDEN_SCOPE: '仅支持清理群聊或陌生私聊记录',
    REVISION_CONFLICT: '设置已在其他位置更新，请点下方刷新后重试',
    INVALID_MIRROR_URL: '下载镜像地址格式无效，请填写有效的 https:// 公开镜像地址',
    MIRROR_INVALID: '下载镜像地址格式无效，请填写有效的 https:// 公开镜像地址',
    MIRROR_EMPTY: '下载镜像地址为空',
    MIRROR_HTTPS_ONLY: '下载镜像地址必须以 https:// 开头',
    MIRROR_CREDENTIALS: '下载镜像地址不能包含用户名或密码',
    MIRROR_QUERY_HASH: '下载镜像地址不能包含查询参数或锚点',
    MIRROR_PRIVATE_HOST: '下载镜像地址不能指向本机或内网地址',
    MIRROR_SPOOF_HOST: '下载镜像域名不安全，请使用正规公开镜像',
    INVALID_WEBUI_URL: '本地连接服务地址仅支持本机地址（如 http://127.0.0.1:6099）',
    INVALID_TAG: '安装包版本标识无效，已中止下载',
    SSRF_BLOCKED: '下载地址安全校验未通过，请更换公开 https:// 镜像后重试',
    'Owner authentication required.': '需要主人身份验证后才能执行此操作',
    Unavailable: 'QQ 分身服务暂时不可用',
    'Validation failed.': '部分填写内容有误，请检查后重试',
    'Invalid ws:// or wss:// URL.': '连接地址需要以 ws:// 或 wss:// 开头',
    'Invalid QQ ID or OpenID.': 'QQ 号格式不正确，需为 5–19 位数字',
    'Bot QQ must be 5-18 digits.': '小号 QQ 号需为 5–19 位数字',
    'Owner QQ must be 5-18 digits.': '你的 QQ 号需为 5–19 位数字',
    'Voice ID must not be empty.': '音色不能为空',
    'Voice ID must be at most 64 characters.': '音色长度不能超过 64 个字符',
    'Speech rate out of bounds.': '语速需在 0.75–1.50 之间',
    'Voice reply mode must be text_only, rare, balanced, frequent, or voice_first.': '语音回复模式选项无效，请重新选择',
    'Invalid speech rate': '语速需在 0.75–1.50 之间',
    'Missing TTS API key': '当前声音来源尚未填写 API Key',
    'Failed to persist settings.': '保存设置失败，请稍后重试',
    'Failed to bind verified owner.': '绑定主人 QQ 失败，请稍后重试',
    'Sticker not found.': '未找到该表情包，可能已被删除',
    'Sticker image data is required.': '图片文件内容为空，请重新选择',
    'Sticker image data is empty.': '图片文件内容为空，请重新选择',
    'Caption required.': '表情包描述不能为空',
    Required: '此项不能为空',
    'Only social_dm:* and social_group:* can be cleared.': '仅支持清理群聊或陌生私聊记录',
    'Scope not found.': '未找到对应的聊天记录',
  },
  en: {
    'qq.err.ws_scheme': 'Connection URL must start with ws:// or wss://',
    'qq.err.ws_invalid': 'Invalid WebSocket URL',
    'qq.err.bot_qq': 'Bot QQ number must be 5–19 digits',
    'qq.err.owner_qq': 'Your QQ number must be 5–19 digits',
    'qq.err.voice_id': 'Voice cannot be empty and must be at most 64 characters',
    'qq.err.speech_rate': 'Speech rate must be between 0.75 and 1.50',
    'qq.err.plugin_disabled': 'QQ companion service is not enabled',
    'qq.err.host_rpc': 'Request failed; please retry',
    'qq.err.invalid_reply': 'Unexpected response from service',
    'qq.err.transport': 'Local connection interrupted',
    'qq.err.load_failed': 'Failed to load settings',
    'qq.err.login_load_failed': 'Failed to check QQ login status',
    'qq.err.login_action_failed': 'QQ login action failed',
    'qq.err.poll_stopped': 'Status refresh paused after repeated errors; click retry to resume',
    'qq.err.sticker_too_large': 'Image exceeds the 8 MB limit; please choose a smaller file',
    'qq.err.sticker_unsupported_type': 'Only PNG, JPG, GIF, and WebP images are supported',
    'qq.err.sticker_empty_file': 'Selected image file is empty',
    'qq.err.sticker_read_failed': 'Could not read the image file; please retry',
    'qq.err.sticker_upload_failed': 'Sticker upload failed; please retry',
    'qq.err.sticker_caption_required': 'Please enter a sticker caption before saving',
    'qq.err.sticker_update_failed': 'Could not save sticker changes; please retry',
    'qq.err.local_import_empty': 'Enter a local QQ bridge .zip file or extracted directory path',
    'qq.err.local_import_failed': 'Could not import the local QQ bridge package; check the path and try again',
    'qq.err.surf_disabled': 'Idle video watching is off; turn on "Watch videos when idle" above',
    'qq.err.surf_silent_active': 'Do Not Disturb is active; video watching is paused',
    'qq.err.surf_unavailable': 'Video browsing is currently unavailable; please try again later',
    'qq.err.surf_trigger_failed': 'Could not complete video browse run; please try again',
    'qq.err.surf_frame_count': 'Snapshots per video must be between 0 and 8',
    'qq.err.proactive_min_interval': 'Minimum interval must be between 15 and 720 minutes',
    'qq.err.proactive_quiet_hour': 'Quiet hours must be between 0 and 23',
    'qq.err.proactive_threshold': 'Proactive check-in frequency must be between 50 and 99',
    'qq.err.proactive_rate': 'Longing pace must be between 0.2 and 2.5 per minute',
    'qq.err.proactive_trigger_failed': 'Could not trigger proactive reachout; please retry',
    'qq.err.owner_agent_cancel_failed': 'Could not cancel the running desktop task; please retry',
    'Owner agent mode must be off, explicit, or auto.': 'Invalid remote desktop task mode; please choose a valid option',
    'Invalid target desktop session ID.': 'Invalid target desktop session ID; please choose another session',
    'Owner agent bridge unavailable.': 'Remote desktop task bridge is currently unavailable',
    'qq.err.memories_load_failed': 'Could not load QQ memories; please retry',
    'qq.err.memories_delete_failed': 'Could not delete QQ memory; please retry',
    'qq.err.memories_extract_failed': 'Could not extract QQ memories; please retry',
    'qq.err.chat_load_failed': 'Could not load QQ conversations; please retry',
    'qq.err.chat_messages_failed': 'Could not load chat messages; please retry',
    'qq.err.chat_sync_failed': 'Could not sync friends and groups; verify QQ is connected',
    'qq.err.chat_send_failed': 'Failed to send QQ message; verify connection and retry',
    'qq.err.chat_trust_failed': 'Failed to update contact trust status; please retry',
    'qq.err.chat_nudge_failed': 'Failed to send test nudge; please retry',
    'qq.err.chat_gateway_disconnected': 'QQ gateway is disconnected; cannot send messages',
    gateway_disconnected: 'QQ gateway is disconnected; sign in under Connection & Settings first',
    'QQ gateway is not connected.': 'QQ gateway is disconnected; sign in under Connection & Settings first',
    'OneBot gateway is not connected.': 'QQ gateway is disconnected; sign in under Connection & Settings first',
    'OneBot not connected.': 'QQ gateway is disconnected; sign in under Connection & Settings first',
    'Target is blocked.': 'Recipient is blocked; sending was cancelled',
    'Recipient is blocked.': 'Recipient is blocked; sending was cancelled',
    'Target contact or group is blocked.': 'Recipient is blocked; sending was cancelled',
    'Contact or group is blocked.': 'Recipient is blocked; sending was cancelled',
    'Panic silent is active; outbound QQ sends are blocked.': 'Do Not Disturb is active; outbound QQ messages are paused',
    'Invalid contact scopeKey (owner_main cannot be modified).': 'Owner conversation trust status cannot be modified',
    'Invalid trustStatus.': 'Invalid contact trust status',
    'Invalid manual QQ message payload.': 'Invalid message payload; please check and retry',
    'Message text must not be empty.': 'Enter a message before sending',
    'Message text is required.': 'Enter a message before sending',
    'Message text cannot be empty.': 'Enter a message before sending',
    'Owner QQ is not configured.': 'Your QQ number is not configured; add and save it in Connection & Settings first',
    'Do Not Disturb is active.': 'Do Not Disturb is active; sending is paused',
    LOCAL_PATH_EMPTY: 'Enter a local QQ bridge .zip file or extracted directory path',
    LOCAL_PATH_UNSAFE: 'Unsupported path format; enter the full path to a standard local folder or .zip file',
    LOCAL_PATH_NOT_FOUND: 'Local file or folder not found; check the path and try again',
    INVALID_ZIP_MAGIC: 'Selected file is not a valid ZIP archive',
    INVALID_NAPCAT_LAYOUT: 'No valid local QQ bridge launcher files found inside the archive or folder',
    UNSAFE_SYMLINK: 'Symbolic links are not allowed for local import',
    ZIP_BOMB_LIMIT: 'Archive exceeds safe file count, nesting depth, or uncompressed size limits',
    platform_risk_backoff_active: 'Cooling down due to platform rate limit',
    daily_surf_token_budget_exhausted: 'Daily video-watching budget reached',
    already_running: 'A video browse run is already in progress',
    surfed_popular_bilibili: 'Browsed Bilibili popular feed',
    surfed_trending_douyin: 'Browsed Douyin trending feed',
    no_unseen_popular_video: 'No unseen popular videos right now',
    no_unseen_douyin_trend: 'No unseen Douyin trending topics right now',
    invalid_popular_response: 'Unexpected response from Bilibili popular feed',
    douyin_anticrawl_blocked: 'Douyin anti-crawl verification blocked hot-feed access; you can still share a Douyin link in chat',
    douyin_unavailable: 'Douyin hot feed is temporarily unavailable; retry later or share a Douyin link in chat',
    invalid_douyin_response: 'Unexpected response from Douyin feed; please retry later',
    douyin_fetch_failed: 'Failed to reach Douyin; check your network connection',
    surf_disabled: 'Idle video watching is off; turn on "Watch videos when idle" above',
    silent_latch_active: 'Do Not Disturb is active; video watching is paused',
    invalid_surf_platform: 'Unsupported video platform option',
    'Invalid surf frame count.': 'Snapshots per video must be between 0 and 8',
    'Invalid surf platform.': 'Unsupported video platform option',
    runtime_disposed: 'QQ companion service is shutting down',
    'qq-running': 'Desktop QQ is currently running; close it first to continue',
    'uac-required': 'System permission is required to start the local QQ bridge',
    'need-provision': 'Install the local QQ bridge first',
    'unsupported-platform': 'Automatic setup is only supported on Windows; expand Advanced to connect an existing local bridge',
    'kill-qq-failed': 'Could not close desktop QQ automatically; please quit QQ manually and retry',
    'start-failed': 'Failed to start the local QQ bridge; please retry',
    'install-failed': 'QQ bridge installation did not finish; check your network or try another mirror',
    'stop-failed': 'Could not stop the local QQ bridge cleanly; please retry',
    'switch-failed': 'Could not switch accounts; refresh the QR code and try again',
    SAFETY_REQUIRED: 'Please confirm dedicated QQ alt-account usage first',
    'Safety acknowledgement required.': 'Please confirm dedicated QQ alt-account usage first',
    UNAVAILABLE: 'QQ companion service is temporarily unavailable',
    UNAUTHORIZED: 'Owner verification is required for this action',
    VALIDATION_ERROR: 'Please check the highlighted fields and try again',
    MISSING_API_KEY: 'API key is required for the selected voice provider',
    NOT_FOUND: 'Item not found or already removed',
    FORBIDDEN_SCOPE: 'Only group or external DM records can be cleared',
    REVISION_CONFLICT: 'Settings were updated elsewhere; refresh and retry',
    INVALID_MIRROR_URL: 'Invalid download mirror URL; enter a valid public https:// URL',
    MIRROR_INVALID: 'Invalid download mirror URL; enter a valid public https:// URL',
    MIRROR_EMPTY: 'Download mirror URL is empty',
    MIRROR_HTTPS_ONLY: 'Download mirror URL must use https://',
    MIRROR_CREDENTIALS: 'Download mirror URL cannot include a username or password',
    MIRROR_QUERY_HASH: 'Download mirror URL cannot include query parameters or fragments',
    MIRROR_PRIVATE_HOST: 'Download mirror URL cannot point to localhost or a private network',
    MIRROR_SPOOF_HOST: 'Download mirror host is not allowed; use a trusted public mirror',
    INVALID_WEBUI_URL: 'Local bridge URL must use a local address (e.g. http://127.0.0.1:6099)',
    INVALID_TAG: 'Invalid release tag; download aborted',
    SSRF_BLOCKED: 'Download URL blocked by safety checks; try another public https:// mirror',
    'Owner authentication required.': 'Owner verification is required for this action',
    Unavailable: 'QQ companion service is temporarily unavailable',
    'Validation failed.': 'Please check the highlighted fields and try again',
    'Invalid ws:// or wss:// URL.': 'Connection URL must start with ws:// or wss://',
    'Invalid QQ ID or OpenID.': 'QQ number must be 5–19 digits',
    'Bot QQ must be 5-18 digits.': 'Bot QQ number must be 5–19 digits',
    'Owner QQ must be 5-18 digits.': 'Your QQ number must be 5–19 digits',
    'Voice ID must not be empty.': 'Voice cannot be empty',
    'Voice ID must be at most 64 characters.': 'Voice must be at most 64 characters',
    'Speech rate out of bounds.': 'Speech rate must be between 0.75 and 1.50',
    'Voice reply mode must be text_only, rare, balanced, frequent, or voice_first.': 'Invalid voice reply mode; please choose a valid option',
    'Invalid speech rate': 'Speech rate must be between 0.75 and 1.50',
    'Missing TTS API key': 'API key is required for the selected voice provider',
    'Failed to persist settings.': 'Failed to save settings; please try again',
    'Failed to bind verified owner.': 'Failed to save your QQ number; please try again',
    'Sticker not found.': 'Sticker not found or already deleted',
    'Sticker image data is required.': 'Selected image file is empty',
    'Sticker image data is empty.': 'Selected image file is empty',
    'Caption required.': 'Sticker caption is required',
    Required: 'This field is required',
    'Only social_dm:* and social_group:* can be cleared.': 'Only group or external DM records can be cleared',
    'Scope not found.': 'Record not found',
  },
}

const ERROR_PATTERNS: ReadonlyArray<{
  readonly test: RegExp
  readonly zh: string
  readonly en: string
}> = [
  {
    test: /(?:mirrorBase|下载镜像|镜像地址|mirror).*(?:仅允许 https|must use https|https:\/\/)/iu,
    zh: '下载镜像地址必须以 https:// 开头',
    en: 'Download mirror URL must start with https://',
  },
  {
    test: /(?:mirrorBase|下载镜像|镜像地址|mirror).*(?:用户名|密码|credentials)/iu,
    zh: '下载镜像地址不能包含用户名或密码',
    en: 'Download mirror URL cannot include a username or password',
  },
  {
    test: /(?:mirrorBase|下载镜像|镜像地址|mirror).*(?:查询参数|片段|query|fragment)/iu,
    zh: '下载镜像地址不能包含查询参数或锚点',
    en: 'Download mirror URL cannot include query parameters or fragments',
  },
  {
    test: /(?:mirrorBase|下载镜像|镜像地址|mirror).*(?:本机|内网|回环|私网|loopback|private)/iu,
    zh: '下载镜像地址不能指向本机或内网地址',
    en: 'Download mirror URL cannot point to localhost or a private network',
  },
  {
    test: /(?:mirrorBase|下载镜像|镜像地址|mirror).*(?:仿冒|内嵌|额外路径|spoof)/iu,
    zh: '下载镜像地址不安全，请使用正规公开镜像前缀',
    en: 'Download mirror URL is not allowed; use a trusted public mirror prefix',
  },
  {
    test: /(?:mirrorBase|下载镜像|镜像地址)/iu,
    zh: '下载镜像地址格式无效，请填写有效的 https:// 公开镜像地址',
    en: 'Invalid download mirror URL; enter a valid public https:// URL',
  },
  {
    test: /仅允许连接本机回环地址|WebUI 地址.*(?:格式不对|仅支持|用户名或密码)/iu,
    zh: '本地连接服务地址仅支持本机地址（如 http://127.0.0.1:6099）',
    en: 'Local bridge URL must use a local address (e.g. http://127.0.0.1:6099)',
  },
  {
    test: /QQ(?:\.exe)?\s*(?:is running|正在运行)/iu,
    zh: '检测到电脑上的 QQ 正在运行，需先关闭后再继续',
    en: 'Desktop QQ is currently running; close it first to continue',
  },
  {
    test: /请先勾选风险确认/u,
    zh: '请先勾选确认使用专用 QQ 小号',
    en: 'Please confirm dedicated QQ alt-account usage first',
  },
  {
    test: /一键托管安装仅支持 Windows/u,
    zh: '自动安装仅支持 Windows，请展开高级设置连接已有的本地连接服务',
    en: 'Automatic setup is only supported on Windows; expand Advanced to connect an existing local bridge',
  },
  {
    test: /外部模式未配置/u,
    zh: '请展开高级设置填写本机连接服务地址与密钥，或直接在已有连接服务中完成登录',
    en: 'Expand Advanced to enter your local bridge URL and token, or sign in directly in your external bridge',
  },
  {
    test: /NapCat WebUI 尚未就绪/u,
    zh: '本地连接服务尚未就绪，请先启动后再试',
    en: 'Local QQ bridge is not ready yet; start it first and try again',
  },
  {
    test: /NapCat 正在后台重启/u,
    zh: '本地连接服务正在后台重启，请稍等十几秒后再试',
    en: 'Local QQ bridge is restarting; wait a moment and try again',
  },
  {
    test: /无法读取托管 NapCat/u,
    zh: '未能读取本地连接服务配置，请重试或重新安装',
    en: 'Could not read local QQ bridge configuration; retry or reinstall',
  },
  {
    test: /获取 NapCat 版本失败/u,
    zh: '获取连接服务最新版本失败，请检查网络或更换下载镜像后重试',
    en: 'Could not fetch the latest QQ bridge release; check your network or try a download mirror',
  },
  {
    test: /解压失败|未找到 NapCat 启动文件|压缩包/u,
    zh: '安装包解压未完成，请重试安装',
    en: 'Could not unpack the QQ bridge package; please retry installation',
  },
  {
    test: /已取消启动 NapCat/u,
    zh: '已取消启动本地连接服务',
    en: 'Cancelled starting the local QQ bridge',
  },
  {
    test: /启动 NapCat 失败/u,
    zh: '本地连接服务启动失败，请重试',
    en: 'Failed to start the local QQ bridge; please retry',
  },
  {
    test: /外部模式不会关闭本机 QQ/u,
    zh: '当前为外部模式，不会自动关闭桌面 QQ',
    en: 'External mode does not close desktop QQ automatically',
  },
  {
    test: /快速登录需要有效的 QQ 号/u,
    zh: '快速登录缺少有效 QQ 号，请改用扫码登录',
    en: 'Quick login requires a valid QQ number; please scan the QR code instead',
  },
  {
    test: /不支持的 NapCat 模式/u,
    zh: '不支持的连接模式',
    en: 'Unsupported connection mode',
  },
  {
    test: /登录协调器已释放/u,
    zh: 'QQ 登录服务正在重启，请稍后重试',
    en: 'QQ login service is restarting; please retry shortly',
  },
  {
    test: /login rate limit|WebUI 登录太频繁/iu,
    zh: '登录请求过于频繁，请等待一分钟后再试',
    en: 'Too many login requests; please wait a minute and try again',
  },
  {
    test: /token is invalid|WebUI token 不对|Unauthorized|WebUI 登录态失效|Authorization Failed/iu,
    zh: '本地连接服务密钥无效或已失效，请重新填写后重试',
    en: 'Local bridge token is invalid or expired; please update it and retry',
  },
  {
    test: /Server token not initialized/iu,
    zh: '本地连接服务仍在初始化，请稍等几秒再试',
    en: 'Local QQ bridge is still initializing; try again in a few seconds',
  },
  {
    test: /QRCode (?:Get|Refresh) Error|刷新二维码失败|还没生成好二维码/iu,
    zh: '二维码尚未生成就绪，请稍后再点「刷新二维码」',
    en: 'QR code is not ready yet; click Refresh QR Code in a moment',
  },
  {
    test: /获取 B 站二维码失败|请求 B 站二维码失败|B 站返回了空的二维码数据/u,
    zh: '获取 B 站二维码失败，请稍后重试',
    en: 'Could not load Bilibili QR code; please try again',
  },
  {
    test: /缺少 B 站二维码/u,
    zh: '请先点击生成 B 站二维码',
    en: 'Generate a Bilibili QR code first',
  },
  {
    test: /B 站二维码已过期/u,
    zh: 'B 站二维码已过期，请刷新二维码重试',
    en: 'Bilibili QR code expired; refresh to try again',
  },
  {
    test: /轮询 B 站登录|B 站登录回调缺少/u,
    zh: '检查 B 站扫码状态失败，请刷新二维码重试',
    en: 'Could not verify Bilibili QR sign-in; refresh and try again',
  },
  {
    test: /Max redirect hops|重定向|SSRF/iu,
    zh: '下载链接安全校验未通过，请更换下载镜像后重试',
    en: 'Download link failed safety checks; try another download mirror',
  },
  {
    test: /(?:sticker|image|payload|file).*(?:too large|exceeds|max|8\s*mb|8\s*mib|16\s*mib|size limit)|图片超过/iu,
    zh: '图片超过 8 MB 限制，请换一张小一点的图片',
    en: 'Image exceeds the 8 MB limit; please choose a smaller file',
  },
  {
    test: /(?:unsupported|invalid).*(?:image|sticker|format|mime|magic|svg|html)|not a valid.*image/iu,
    zh: '图片格式不受支持，仅支持 PNG、JPG、GIF、WebP 图片',
    en: 'Unsupported image format; only PNG, JPG, GIF, and WebP images are allowed',
  },
  {
    test: /(?:invalid|empty|malformed).*base64/iu,
    zh: '图片数据无效，请重新选择图片上传',
    en: 'Invalid image payload; please choose the file again',
  },
  {
    test: /^focus_state_blocked:/u,
    zh: '当前非空闲专注状态，等待空闲后再看视频',
    en: 'Waiting for an idle focus window before watching videos',
  },
  {
    test: /^douyin_anticrawl/iu,
    zh: '抖音触发反爬验证或风控拦截，暂时无法抓取热榜；把抖音链接发到聊天里也能看',
    en: 'Douyin anti-crawl verification blocked hot-feed access; you can still share a Douyin link in chat',
  },
  {
    test: /^douyin_unavailable/iu,
    zh: '抖音热榜服务暂时不可用，请稍后重试或发送抖音链接到聊天中',
    en: 'Douyin hot feed is temporarily unavailable; retry later or share a Douyin link in chat',
  },
  {
    test: /^bilibili_api_code:/u,
    zh: 'B 站接口返回限流或异常，已自动退避',
    en: 'Bilibili API returned an error or rate-limit code',
  },
  {
    test: /^fetch_error:/u,
    zh: '请求 B 站失败，请检查网络连接',
    en: 'Failed to reach Bilibili; check your network connection',
  },
  {
    test: /Windows 设备路径|网络共享路径|上级目录穿越|受限设备名|绝对路径|备用数据流|非法冒号|结尾点号/u,
    zh: '路径格式不受支持，请填写本机常规文件夹或压缩包的完整路径',
    en: 'Unsupported path format; enter the full path to a standard local folder or .zip file',
  },
  {
    test: /超出上限|安全上限|目录层级超过/u,
    zh: '压缩包内容过大或文件数量超出安全上限，已取消导入',
    en: 'Archive exceeds safe file count, nesting depth, or uncompressed size limits',
  },
  {
    test: /未找到指定的本地文件或目录/u,
    zh: '未找到指定的本地文件或目录，请确认路径正确',
    en: 'Local file or directory not found; verify the path and try again',
  },
  {
    test: /不是有效的 ZIP|压缩包体积不合法/u,
    zh: '所选文件不是有效的 ZIP 压缩包，请确认下载完整',
    en: 'Selected file is not a valid ZIP archive',
  },
  {
    test: /符号链接/u,
    zh: '出于安全限制，不支持导入包含符号链接的路径或目录',
    en: 'Symbolic links are not permitted for local import',
  },
  {
    test: /panic silent is active|outbound qq sends are blocked/iu,
    zh: '当前处于免打扰状态，已暂停发送 QQ 消息',
    en: 'Do Not Disturb is active; outbound QQ messages are paused',
  },
  {
    test: /target contact or group is blocked|contact or group is blocked/iu,
    zh: '该联系人或群聊已被屏蔽，已取消发送',
    en: 'Recipient is blocked; sending was cancelled',
  },
  {
    test: /owner_main cannot be modified|invalid contact scopekey/iu,
    zh: '主人身份会话的信任状态不可修改',
    en: 'Owner conversation trust status cannot be modified',
  },
  {
    test: /not connected|gateway.*disconnect|未连接|已断开/iu,
    zh: 'QQ 网关未连接，请先在「连接与设置」中完成扫码登录',
    en: 'QQ gateway is disconnected; sign in under Connection & Settings first',
  },
  {
    test: /rate.?limit|发送太快|过于频繁/iu,
    zh: '发送过于频繁，请稍后再试',
    en: 'Sending too fast; please wait a moment and try again',
  },
  {
    test: /未找到有效的 NapCat/u,
    zh: '未在安装包或目录中找到本地连接服务启动文件，请确认安装包完整',
    en: 'No valid local QQ bridge files found inside the selected archive or folder',
  },
]

const INSTALL_STAGES: Readonly<Record<QqLocale, Readonly<Record<string, string>>>> = {
  zh: {
    prepare: '准备下载',
    resolve: '获取版本',
    download: '下载安装包',
    verify: '校验安装包',
    extract: '解压安装包',
    configure: '写入配置',
    done: '安装完成',
    cancelled: '已取消',
    '准备下载': '准备下载',
    '获取版本': '获取版本',
    '解析版本': '获取版本',
    '下载安装包': '下载安装包',
    '下载中': '下载安装包',
    '校验压缩包': '校验安装包',
    '解压': '解压安装包',
    '解压安装包': '解压安装包',
    '安装完成': '安装完成',
    '已取消': '已取消',
  },
  en: {
    prepare: 'Preparing download',
    resolve: 'Fetching latest release',
    download: 'Downloading package',
    verify: 'Verifying package',
    extract: 'Extracting files',
    extracting: 'Extracting files',
    configure: 'Configuring bridge',
    done: 'Completed',
    cancelled: 'Cancelled',
    '准备下载': 'Preparing download',
    '获取版本': 'Fetching latest release',
    '解析版本': 'Fetching latest release',
    '下载安装包': 'Downloading package',
    '下载中': 'Downloading package',
    '校验压缩包': 'Verifying package',
    '解压': 'Extracting files',
    '解压安装包': 'Extracting files',
    '安装完成': 'Completed',
    '已取消': 'Cancelled',
  },
}

const RAW_LLM_OR_TRANSPORT_PATTERNS: ReadonlyArray<{
  readonly tests: readonly RegExp[]
  readonly zh: string
  readonly en: string
}> = [
  {
    tests: [/\b(?:401|403)\b|unauthorized|forbidden|invalid[_\s-]?api[_\s-]?key|auth(?:entication)?\s+failed/iu],
    zh: '模型鉴权失败，请检查 API Key 是否正确或已过期',
    en: 'Model authentication failed; check your API key and retry',
  },
  {
    tests: [/\b402\b|insufficient[_\s-]?(?:balance|quota|funds|credits?)|quota(?:\s+exceeded)?|payment\s+required/iu],
    zh: '模型额度或余额不足，请检查账号额度后重试',
    en: 'Model quota or balance is exhausted; check your account and retry',
  },
  {
    tests: [/\b429\b|rate[_\s-]?limit(?:ed)?|too\s+many\s+requests/iu],
    zh: '模型请求过于频繁，请稍后再试',
    en: 'Model request rate limit reached; wait a moment and retry',
  },
  {
    tests: [/\b50[0-4]\b|provider\s+5\d{2}|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout/iu],
    zh: '模型服务暂时不可用，请稍后重试',
    en: 'Model service is temporarily unavailable; please retry later',
  },
  {
    tests: [/\b(?:etimedout|timed?\s*out|timeout)\b/iu],
    zh: '请求超时，请检查网络连接后重试',
    en: 'Request timed out; check your network connection and retry',
  },
  {
    tests: [/\berr_invalid_url\b|\binvalid\s+url\b/iu],
    zh: '服务地址格式无效，请检查连接配置后重试',
    en: 'Invalid service URL; check your connection settings and retry',
  },
  {
    tests: [
      /\b(?:econnrefused|econnreset|enotfound|eai_again|ehostunreach|enetunreach|epipe)\b/iu,
      /socket\s+(?:closed|hang\s+up)|deepseek\s+messages|fetch\s+failed|failed\s+to\s+fetch|load\s+failed/iu,
      /transport\s+failed|network\s+request\s+failed|network\s*error|^(?:typeerror:|error:|networkerror)|\n\s+at\s+/iu,
      /cannot\s+read\s+propert|is\s+not\s+a\s+function|is\s+not\s+defined/iu,
    ],
    zh: '模型服务或网络连接失败，请检查模型配置后重试',
    en: 'Model or network request failed; check your model settings and retry',
  },
]

const SENSITIVE_ERROR_DETAIL_RE = new RegExp(
  [
    '\\bBearer\\s+\\S+',
    '|\\b(?:Set-)?Cookie\\s*[:=]',
    '|\\b(?:SESSDATA|bili_jct|DedeUserID(?:__ckMd5)?|buvid[34]|sid)\\s*=',
    '|\\bAuthorization\\s*[:=]',
    '|\\bsk-[A-Za-z0-9_-]{6,}',
    '|\\bgh[pousr]_[A-Za-z0-9_]{12,}',
    '|\\beyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}',
    '|-----BEGIN\\s+[A-Z0-9\\s-]*PRIVATE\\s+KEY-----',
    '|(?:access[\\s_-]?token|refresh[\\s_-]?token|api[\\s_-]?key|secret[\\s_-]?key|client[\\s_-]?secret|session[\\s_-]?id|token|cookie|password|passwd)\\s*[:=：]\\s*\\S+',
  ].join(''),
  'iu',
)

const RAW_STACK_OR_INTERNAL_ERROR_RE = new RegExp(
  [
    '\\n\\s+at\\s+',
    '|^(?:Error|TypeError|RangeError|SyntaxError|ReferenceError|URIError|EvalError|AggregateError|SqliteError|AssertionError|DOMException)\\s*:',
    '|\\b(?:SQLITE_[A-Z0-9_]+|ERR_[A-Z0-9_]+|ONEBOT_[A-Z0-9_]+|PANIC_SILENT_[A-Z0-9_]+|EACCES|ENOENT|EISDIR|ENOTDIR|EMFILE|EBUSY|EPERM)\\b',
    '|^[A-Z][A-Z0-9_]{3,}(?:\\s*[:(].*)?$',
    '|[A-Za-z]:\\\\[^\\s]+|/(?:Users|home|var|tmp|etc|opt|srv|packages|node_modules)/[^\\s]+',
  ].join(''),
  'u',
)

function classifyQqTransportOrLlmError(text: string, locale: QqLocale): string | undefined {
  if (
    /[\u3400-\u9fff]/u.test(text)
    && !/deepseek\s+messages|err_invalid_url|\n\s+at\s+/iu.test(text)
    && !SENSITIVE_ERROR_DETAIL_RE.test(text)
  ) {
    return undefined
  }
  for (const rule of RAW_LLM_OR_TRANSPORT_PATTERNS) {
    if (rule.tests.some(re => re.test(text))) return rule[locale]
  }
  return undefined
}

/**
 * Translate a `qq.err.*` code, structured Host error code, or diagnostic message cleanly for `zh` and `en`.
 * Never leaks internal field identifiers (`mirrorBase`), raw English stacks/error codes,
 * credentials, or raw Chinese strings in English locale.
 * @param codeOrDetail - Error code key or Host error text.
 * @param locale - Active UI locale.
 * @returns Localized human-readable diagnostic message.
 */
export function translateQqErrorCode(codeOrDetail: string, locale: QqLocale): string {
  const fallbackMsg = ERROR_MESSAGES[locale]['qq.err.host_rpc']
    ?? (locale === 'en' ? 'Request failed; please retry' : '操作失败，请稍后重试')
  const trimmed = codeOrDetail.trim()
  if (!trimmed) return fallbackMsg
  const mapped = ERROR_MESSAGES[locale][trimmed]
  if (mapped !== undefined) return mapped
  if (/^Expected revision \d+, current \d+$/u.test(trimmed)) {
    return ERROR_MESSAGES[locale].REVISION_CONFLICT ?? fallbackMsg
  }
  for (const rule of ERROR_PATTERNS) {
    if (rule.test.test(trimmed)) return rule[locale]
  }
  const scrubbed = trimmed
    .replace(/\bmirrorBase\b/gu, locale === 'en' ? 'download mirror URL' : '下载镜像地址')
    .replace(/免注入独立版/gu, locale === 'en' ? 'standalone mode' : '独立运行模式')
  if (locale === 'en' && /[\u3400-\u9fff]/u.test(scrubbed)) {
    if (/NapCat 注入未生效|建议切换为「(?:免注入独立版|独立运行模式)」/u.test(scrubbed)) {
      return 'Timed out waiting for the local QQ bridge: desktop QQ opened, but could not attach. Switch to standalone mode.'
    }
    const httpMatch = /\bHTTP\s+\d{3}\b/u.exec(scrubbed)
    return httpMatch
      ? `QQ service error (${httpMatch[0]}). Please try again.`
      : 'QQ service reported an error. Please try again.'
  }
  const transportMsg = classifyQqTransportOrLlmError(scrubbed, locale)
  if (transportMsg !== undefined) return transportMsg
  if (SENSITIVE_ERROR_DETAIL_RE.test(scrubbed) || RAW_STACK_OR_INTERNAL_ERROR_RE.test(scrubbed)) {
    return fallbackMsg
  }
  if (locale === 'zh' && /[\u3400-\u9fff]/u.test(scrubbed)) {
    return scrubbed
  }
  return fallbackMsg
}

/**
 * Localize a raw installer stage code or Chinese stage name for the active UI locale.
 * @param stage - Raw stage text from `installJob.stage`.
 * @param locale - Active UI locale.
 * @returns Localized stage text (never raw Chinese in `en`).
 */
export function translateInstallStage(stage: string, locale: QqLocale): string {
  const clean = stage.trim()
  if (!clean) return ''
  const direct = INSTALL_STAGES[locale][clean] ?? INSTALL_STAGES[locale][clean.toLowerCase()]
  if (direct !== undefined) return direct
  if (locale === 'en' && /[\u3400-\u9fff]/u.test(clean)) return ''
  return clean
}
