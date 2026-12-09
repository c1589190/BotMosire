# OneBot 模块设计与能力盘点

## Context

118 上的 BotMosire `v0.1.2` 用一个来源进程连接另一台机器上的正向 WebSocket。连接实际报告 `LLOneBot 8.3.2`、`v11` 和登录在线。现版发送固定输出文本段，MCP 有原会话回复，CLI 另有按会话主动发文本。已有的 Inbox 和消息板负责去重、会话定位、发送状态和历史。

### 2026-12-09 现场证据

| 证据 | 观察结果 |
| --- | --- |
| 连接和身份 | `get_version_info`、`get_status`、`get_login_info` 成功。 |
| 发送能力声明 | `can_send_image` 和 `can_send_record` 都返回 `yes=true`。旧版本已实测文本。Agent 报告曾临时直连发图，本次调查只做了只读调用。 |
| 好友与群只读 | 好友列表、群列表、群详情、成员列表、成员详情、群荣誉和陌生人信息成功。 |
| 历史和群文件 | 在所有者的私聊和测试群，`get_friend_msg_history`、`get_group_msg_history`、`get_group_file_system_info` 和 `get_group_root_files` 首轮超时，独立连接延长等待后均成功。尚需验收真实数据的翻页和附件传输。 |
| 能力枚举和其他扩展 | `get_supported_actions` 返回 1404，能力盘点取自版本注册表。`get_group_shut_list` 和 `get_group_system_msg` 未在本次窗口内回复。`get_group_notice_acklist` 返回 1404，源码注册的是带下划线的 `_get_group_notice_acklist`，需要对具体公告验证。 |
| 端到端写入 | 本次未实测富消息、撤回、上传、申请审批、群管理或服务运维。它们的源码证据与实机结果分别记录。 |

[OneBot 11 公开 API](https://github.com/botuniverse/onebot-11/blob/master/api/public.md) · [标准消息段](https://github.com/botuniverse/onebot-11/blob/master/message/segment.md) · [LLOneBot v8.3.2 发布](https://github.com/LuckyLilliaDev/LuckyLilliaBot/releases/tag/v8.3.2) · [版本动作注册表](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/dc2b2b90092ef0f571b5546878288b83fff1e436/src/onebot11/action/index.ts) · [动作名称](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/dc2b2b90092ef0f571b5546878288b83fff1e436/src/onebot11/action/types.ts)

## Goals / Non-Goals

**Goals**

- 覆盖此版本注册表中有实际业务语义的 QQ 功能。每条 canonical action 对应工具、已有等价操作、内部依赖或有依据的不可用原因。覆盖表随适配器版本维护。
- 标准动作走通用适配；LLOneBot 扩展使用版本绑定的参数和响应映射。其他提供者使用其已确认的能力集合。
- 每个 Agent 工具与 CLI 共享业务命令、账号权限和执行结果。Supervisor 继续托管来源，DSH 只接 MCP。

**Non-Goals**

- 计划基线限定此部署上的 OneBot 11。宿主切换、Satori、QQ 官方渠道、微信、定时任务和长时记忆各有独立的职责与交付范围。

## Decisions

### 模块归属

| 模块 | 核心职能 | 实现入口与接口 |
| --- | --- | --- |
| **OneBot 来源与适配** | 代表指定 QQ 账号和提供者通信。管理连接、回执、账号验证，转换动作、消息段和事件，报告提供者能力与错误。 | 拆分现有 `src/onebot.ts` 的传输与语义映射；每账号单连接，目录通过 `qq_capabilities`、`qq_source_status` 提供。事件含 `message`、`notice`、`request`、`meta_event`。 |
| **消息板及 Inbox** | 消息板保存收发、引用、撤回和点名等事实；Inbox 决定何时唤醒和什么待办需要 ACK。 | `message-board.ts`、`inbox.ts`、`inbox-panel.ts`。支持 `qq_message_get`、`qq_mentions`、`qq_search`，保留原工具和两小时默认摘要。导入平台历史是显式操作，保留来源，去重且不产生实时待办。 |
| **QQ 出站** | 将 Agent 的发送意图变成一次可核对的 QQ 操作。支持选择目标、组合消息段、转发、撤回和表态。 | `qq_send`、兼容增强的 `qq_reply`、`qq_forward`、`qq_recall`、`qq_reaction`、`qq_operation_status`。同账号内按本地序号解析引用、转发和撤回，引用还需同会话。 |
| **QQ 目录和历史** | 让 Agent 找人、找群、定位消息及回查平台历史。 | `qq_contacts`、`qq_groups`、`qq_group_members`、`qq_profile`、`qq_history`、`qq_remote_history`。明确数据来源、分页边界、账号和读取权限。 |
| **QQ 媒体与文件** | 在 QQ 与 BotMosire 之间取回或交付可使用的附件。处理图片、语音、视频、附件、语音转写、OCR、群文件、相册与闪传。 | 保留 `qq_media_view`、`qq_voice_view`、`qq_transcribe`、`qq_forward_view`，增加 `qq_file`、`qq_group_files`、`qq_album`、`qq_flash_file`。 |
| **QQ 好友、群与账号操作** | 让所有者和 Agent 处理申请、管理关系和群、操作登录账号资料或状态。 | `qq_requests`、`qq_friend_manage`、`qq_group_manage`、`qq_group_notice`、`qq_account_manage`。动作参数采用带判别字段的 schema，明确目标、所需平台权限和结果。 |
| **提供者运维与托管** | 执行配置、重启与连通诊断等有明确对象的所有者操作，恢复连接并核对状态。 | `qq_provider_admin` 和对应 CLI，经 Supervisor 路由。配置查看返回脱敏结果；凭据在执行器内使用。 |
| **MCP 和 CLI** | 提供可发现、带参数说明的入口，展示统一结果。 | `src/mcp.ts`、`src/control.ts`、`src/cli.ts` 共用业务命令和校验，由来源和 Inbox 执行。连接真实 OneBot 时不公布模拟来源工具。 |

### LLOneBot 8.3.2 动作归属

注册清单里的异步与限流后缀映射到同一业务动作。需要确定写结果时使用可关联回执的调用。以下是 canonical 名称，主线用结构化工具覆盖，行为相同的动作共用入口。

| 归属 | 动作 |
| --- | --- |
| 来源能力与事件 | `get_version_info`、`get_status`、`get_login_info`、`can_send_image`、`can_send_record`、`get_event`。事件补读与实时事件使用同一去重规则。 |
| 出站与标记 | `send_msg`、`send_private_msg`、`send_group_msg`、`send_forward_msg`、`send_group_forward_msg`、`send_private_forward_msg`、`forward_friend_single_msg`、`forward_group_single_msg`、`delete_msg`、`mark_msg_as_read`、`fetch_emoji_like`、`set_msg_emoji_like`、`unset_msg_emoji_like`、`send_group_ai_record`、`send_poke`、`group_poke`、`friend_poke`、`get_ai_characters`、`fetch_custom_face`、`get_recommend_face`。平台已读独立于 Inbox ACK。 |
| QQ 目录与历史 | `get_friend_list`、`get_friends_with_category`、`get_group_list`、`get_group_info`、`get_group_member_info`、`get_group_member_list`、`get_group_honor_info`、`get_stranger_info`、`get_qq_avatar`、`get_msg`、`get_forward_msg`、`get_group_msg_history`、`get_friend_msg_history`、`get_profile_like_count`、`get_profile_like`、`get_profile_like_me`。 |
| 媒体与文件 | `get_image`、`get_record`、`get_file`、`download_file`、`get_private_file_url`、`ocr_image`、`voice_msg_to_text`、`upload_group_file`、`upload_private_file`、`get_group_root_files`、`get_group_files_by_folder`、`get_group_file_url`、`get_group_file_system_info`、`create_group_file_folder`、`delete_group_folder`、`rename_group_file_folder`、`delete_group_file`、`move_group_file`、`rename_group_file`、`set_group_file_forever`、`get_group_album_list`、`get_group_album_media_list`、`create_group_album`、`upload_group_album`、`delete_group_album`、`get_flash_file_info`、`get_flash_file_download_urls`、`download_flash_file`、`upload_flash_file`、`reshare_flash_file`。 |
| 申请、好友与账号 | `get_group_system_msg`、`set_group_add_request`、`set_friend_add_request`、`get_doubt_friends_add_request`、`set_doubt_friends_add_request`、`send_like`、`delete_friend`、`set_friend_remark`、`set_friend_category`、`set_online_status`、`set_qq_profile`、`set_qq_avatar`、`set_input_status`。 |
| 群管理 | `set_group_kick`、`batch_delete_group_member`、`set_group_ban`、`set_group_whole_ban`、`get_group_shut_list`、`set_group_admin`、`set_group_card`、`set_group_name`、`set_group_leave`、`set_group_special_title`、`set_group_portrait`、`set_group_msg_mask`、`set_group_remark`、`get_group_at_all_remain`、`get_essence_msg_list`、`set_essence_msg`、`delete_essence_msg`、`_send_group_notice`、`_get_group_notice`、`_delete_group_notice`、`_get_group_notice_acklist`、`send_group_sign`、`get_group_signed_list`。 |
| 提供者运维 | `get_config`、`set_config`、`set_restart`、`get_robot_uin_range`。重启提交后查新连接和登录身份，配置使用有定义的字段与脱敏视图。 |
| 内部依赖与等价操作 | `get_cookies`、`get_credentials`、`get_csrf_token`、`get_rkey` 供对应的已授权业务操作内部取用。`.handle_quick_operation` 在该版本异步执行且提前返回，回复、审批、撤回和禁言由各自可核对的业务工具提供。`llonebot_debug` 和 `send_pb` 是底层诊断或协议原语，已知业务能力映射到相应结构化接口，逐项登记可证实的专用运维诊断。 |
| 上游占位和替代 | `scan_qrcode` 明确返回暂不支持。`clean_cache` 有待实现标记，`get_guild_list` 固定返回空值，均需报告上游未实现。`get_group_ignore_add_request` 要求改用 `get_group_system_msg`。标准的匿名群管理动作依实际提供者支持记录。 |

以上的动作归属基于 [版本注册源码](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/dc2b2b90092ef0f571b5546878288b83fff1e436/src/onebot11/action/index.ts)。[清理缓存实现](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/v8.3.2/src/onebot11/action/system/CleanCache.ts) · [扫码实现](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/v8.3.2/src/onebot11/action/llbot/system/ScanQRCode.ts) · [请求替代实现](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/v8.3.2/src/onebot11/action/llbot/group/GetGroupAddRequest.ts)

### 命令、结果与附件

- 使用账号、会话类型和目标 ID 寻址。账号无歧义时工具可自动选择；多账号情形要求明确归属。平台与本地消息 ID 分别保存为无精度损失的值。
- Agent 可传本地消息序号或工具返回的结构化目标，运行时解析 OneBot ID。文本、图、表情、引用、@ 是首批发送段。语音、视频、转发、卡片、链接、音乐、位置和特殊表情按实际提供者的发送、读取和模板能力逐项加入。每个方向独立验证，接收端预览保留未知段类型。
- 统一在调用提供者前持久化目标、参数摘要和操作 ID。相同操作 ID 与相同意图返回已有记录，参数变化报冲突。超时或断线记录 `UNKNOWN`，通过历史、通知或查询证据核对。批处理保留逐项结果或可证明的整体结果。
- 附件先解析为本机文件或受控下载来源，再返回本地引用或构建适配器可接收的负载。不同机器上的路径按所属机器处理。文件入站、群文件操作、相册、闪传分别解析提供者 ID，不用消息 ID 猜附件地址。语音转写提供 LLOneBot 和已实现 ASR 两条显式可选路径。
- 平台历史查询的分页游标按提供者维护，回补与消息事实去重。通知抑制和对话待办状态继续由 Inbox 管理。
- 对群请求建立稳定本地引用，关联原账号和提供者参数。批量支持会话、附件和成员相关读写；独立的管理动作逐项返回结果。Agent 直接以已授予的所有者权限调用，平台角色约束与运行时校验对两类入口一致。

## Risks / Trade-offs

- 提供者报告成功可能只表示已派发，存在迟回或只回整体结果。以可观察的回执、查询或事件记录已证明的结果，待查状态保留可查询。
- QQ 账号权限和提供者开关会变化。按账号和版本缓存证据，重连、能力配置变化或版本切换后刷新。权限拒绝、动作未注册、参数错误和超时是不同状态。
- 文件传输和媒体工具有各自超时，长耗时读写应在来源侧执行，Inbox 继续收件。只有可证明前一种路径尚未派发时才切换上传方式。
- 官方标准、源码注册和现场能力会分歧。每项需记录证据级别，生产验收针对实际私聊和测试群。退群、删除、重启等副作用操作在隔离目标上核验。

## Migration Plan

新增出站操作和附件字段，兼容旧文本和旧回执。现有工具入口继续可用，按阶段追加参数和 MCP 工具。先进行本地契约与假 OneBot 测试，再验证真实只读和已获授权目标上的写入。发布沿用运行时和桥接分阶段升级。上线后用同一绑定会话实测 MCP 能力发现、图文送达、操作回执以及重启后的历史读取。
