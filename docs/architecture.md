# BotMosire 架构调查

2026-12-08。首轮架构草案，待原型验证。

## 核心开发目标

BotMosire 独立运行侧包括托管进程及其 Inbox、来源子进程。DSH 插件运行在被托管的 DSH Web 进程内。

### BotMosire 独立运行侧

- **对 Bot 的业务行为与状态延续负责。** 管理各来源和对外工具，决定消息的接收、唤醒、投递与发送策略。消息板、投递状态和会话绑定归 BotMosire 持有，宿主重启或更换时由 BotMosire 接续。
- **对进程生命周期与故障接管负责。** 统一执行托管进程的启停、重启和版本切换，持有部署配置及操作记录。插件失联时，BotMosire 依据外部进程状态接手恢复。用户 CLI 与主 Agent 使用同一用户权限和同一管理接口。

### DSH 插件

- **对 DSH 内的执行与会话体验负责。** 将 BotMosire 的投递和管理意图接到 DSH 原生会话、上下文与工具，网页端和自动唤醒共用同一绑定会话。DSH 持有原生会话，插件负责维护预设与上下文插件的接入。
- **对 DSH 内的观察与就地恢复负责。** 主动上报宿主状态和操作结果，提供宿主实际接受或执行的证据。对宿主内可处理的故障尝试恢复，需要进程级处置时可主动向 BotMosire 发出管理请求。

双方通过宿主无关的接口交接投递、管理请求和执行证据。BotMosire 根据证据更新持久状态，并按策略决定是否继续投递或恢复。[首轮验证顺序](#首轮验证顺序)

## 从旧项目继承什么

bma1 已有 QQ/NapCat 与 Discord 适配和 Java Agent 框架。bma2 把 OneBot 连接、Agent 生命周期及 MCP 工具拆开，已经提供了清晰的职责划分。bma3 是行为基线，有实际的消息板、Inbox、账号路由、Agent 工具和部署记录。

| bma3 参考 | 新项目要保留的行为 |
| --- | --- |
| `OneBot11Client`、`OneBot11Codec`、`Bma3App.ingest` | 每账号一条正向 WebSocket，事件和动作回执共用连接，按 `echo` 关联。保留私聊、群聊、结构化 `@` 与回复段，账号身份参与出站路由。 |
| `MessageBoardStore`、`InboxService` | 持久消息板记录完整消息，Inbox 投影供 Agent 浏览和唤醒。按已展示的批次或条目确认，新的条目继续留在队列。 |
| `QqDelivery`、`QqSendSupport` | 发送先记账，回执按确定程度落状态。超时或异常可能发生在平台已经接收之后，此时保留 `UNKNOWN` 待核对，禁止自动重发。 |
| `dsh-plugin`、`docs/agents/STATUS.md` | DSH 插件曾同时负责 Inbox、预设和 Java 进程管理。12 月 7 日存档记录了 systemd、真实 DSH Web、Mock 模型和假 OneBot 的隔离验证。DSH 停机时 Java 继续收消息，重启后原会话可以处理积压。强杀留下的 `state.v2.json.lock` 阻断自动恢复，当次验证需要手工归档旧锁。 |

旧项目和相应源码位于本地 `research/old/`。上述类名和文档名均相对于 `research/old/bma3/` 的源码树。OneBot 首个适配器的线上契约以 v11 正向 WebSocket 规范和实际选定的 QQ provider 为准。[OneBot 11 正向 WebSocket](https://github.com/botuniverse/onebot-11/blob/master/communication/ws.md)

## 托管进程与子进程

首版采用单仓库、单机部署，生产入口拟为 `botmosire run`。systemd 启动和监督这一个托管进程。Linux 首轮拟用 `KillMode=mixed`，让托管进程先接收停机信号并按顺序收尾，systemd 通过服务 cgroup 兜底清理进程树。各子进程的日常启停和恢复由 BotMosire 负责。[systemd 进程清理规则](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html)

```text
systemd
  |
  +-- BotMosire supervisor
        |
        +-- Inbox                [message board, delivery, SQLite]
        +-- Agent                [one active instance, one bound session]
        +-- Source: OneBot QQ    [events, channel tools]
        +-- Source: Xvfb         [desktop tools, optional events]
        +-- Source: ...
```

| 模块雏形 | 首版职责 |
| --- | --- |
| `src/supervisor/` | 读取配置，启动、监控和回收子进程。维护实例身份、就绪、退出、重启退避和期望运行状态。提供 CLI 与 MCP 共用的 harness 管理接口，记录操作结果。给子进程转发小型控制报文和请求。 |
| `src/inbox/` | 独立子进程。由消息板、投递调度和出站记录组成。集中写入 SQLite，处理来源事件去重、优先级、合并、面板快照、历史查询、ACK、积压和重发判断。 |
| `src/agent/` | 定义宿主适配接口和各宿主的启动方式。托管进程通过它恢复会话、注入面板、订阅运行事件、取消任务并调用宿主命令。首选直接启动独立 profile 的 DSH Web，由同一进程内的插件接入。ACP、Pi 或 OpenCode 可以作为同一个进程槽位的其他适配。 |
| `src/sources/` | 每个配置实例作为可独立恢复的来源进程。`onebot11/` 负责账号连接、入站解析、平台操作和回执。`xvfb/` 负责虚拟桌面、窗口与截图等能力，以及显式启用的事件。来源可发布事件、注册工具，或者两者都提供。 |
| `src/tools/` | 供托管进程使用的工具注册和转发库。工具声明名称、参数、超时和权限要求。按工具类型路由到托管进程、Inbox 或当前就绪的来源。MCP 和宿主 SDK 共用工具逻辑。 |
| `src/protocol/` | 共享的进程注册、就绪、事件发布、投递确认和工具调用契约。为事件和调用定义可关联的 ID、超时和错误类型。首版用 Node 父子 IPC 转发自有子进程间的小型报文，附件和截图传引用。 |

同一个运行目录只允许一个托管进程接管。托管进程先启动 Inbox，再启动各来源和 Agent。Inbox 可在 Agent 初始化、暂停或重启时继续接收事件。已绑定会话恢复且 Agent 可接收新任务后，Inbox 继续调度。Inbox 重启期间，来源保留有上限的待写入事件，恢复后重新提交。全局停机时先暂停新投递并给 Agent 收尾时间，再停止来源并给 Inbox 留出落盘时间。托管进程按需终止超时的子进程树，外部守护进程处理整个服务退出时的残留。[Node.js 子进程与 IPC](https://nodejs.org/api/child_process.html)

| 首版接口 | 行为 |
| --- | --- |
| 来源 → Inbox `publishEvent` | 携带来源、事件 ID 和消息或产物引用。Inbox 落盘后返回接收回执，重复提交返回已有回执。 |
| Inbox → Agent `offerBatch` | 携带绑定的会话、批次 ID、条目 ID 和有界预览，由托管进程的宿主适配器注入。宿主接受证据与运行终态分别回报。 |
| Agent → 工具库 `callTool` | 根据工具声明转发给托管进程、Inbox 或对应来源。聊天发送由 Inbox 记录，再由来源向平台发出。 |
| CLI 或 Agent MCP → 托管进程 | 共用 harness 管理接口。影响当前 Agent 进程的操作先返回可查询的操作 ID，由托管进程接着执行。 |

### Inbox 与消息板

保留 bma3 的 Inbox。消息板是消息原文、历史和平台送达结果的事实源。Inbox 是基于同一批数据生成的未读面板和唤醒队列。这两个模块同处一个子进程，可以在同一个事务里写入已接受的事件和投递记录。来源收到持久化确认后再推进可续读游标。OneBot 断线期间能否补齐未收到的消息取决于 provider 的回放或历史支持。

来源可建议优先级和唤醒原因，由 Inbox 按来源和会话策略确定是否静默记录、合并或立即推送。首版支持私聊、群聊点名、引用、普通群消息和工具类来源的事件。投递前冻结要展示的条目，保存批次 ID、版本和条目 ID。晚到的消息进入下一批。Agent 接收有界预览，需要时再查完整消息。

首版只向一个已绑定的 Agent 会话自动投递，一个自动唤醒任务进入执行后，其他批次继续排队。绑定引用稳定的宿主会话，当前进程代次由托管进程确认。Inbox 分别记录来源事件已落盘、面板已被宿主接受、Agent 运行已结束和平台已送达。面板 ACK 只覆盖这一批实际接受的条目，重复确认返回已有结果。宿主接受需有应用层证据，IPC 写入本身只记录传输进度。进程异常停止时先核对已保存的投递意图和宿主状态，无法确定的批次保留为待确认。[Node.js IPC 发送语义](https://nodejs.org/api/child_process.html#subprocesssendmessage-sendhandle-options-callback)

QQ 等聊天回复经 Inbox 先记录发送操作 ID、账号和目标，校验后由来源实施平台调用。已可能交给平台但回执丢失的发送进入 `UNKNOWN` 并等待核对。入站会话键保留平台、接入账号、会话标识。外部 ID 在解析时保留精度并以字符串表示。Agent 可以操作实例所有者配置的各渠道账号，Inbox 按目标账号和会话校验出站路由。

调试提问通过实例本地 CLI 进入同一 Inbox。Inbox 同时保存问题、请求 ID、截止时间和后续答复。宿主插件等绑定会话空闲且 MCP 就绪后注入问题。Agent 经 `debug_reply` 回传到原请求，操作者可以通过 CLI 读取结果。[调试命令](../README.md#向-bot-提问调试)

### Harness 管理与 MCP

托管进程同时看进程退出、插件心跳、宿主协议就绪和执行进展。DSH 插件上报宿主内部状态和恢复结果，进程退出与响应超时由托管进程独立观察。意外退出按带退避的重启策略处理，先确认旧实例退出，再恢复原会话。模型限流、长回合和来源断线分别显示状态。宿主长时间无响应时先尝试取消或有序退出，超过期限再终止。人工停用的期望状态保存下来，服务自身重启后仍可识别。

按 [项目设计原则](../AGENTS.md#项目设计原则)，主 Agent 与用户 CLI 共用实例所有者的完整操作权限。托管进程持有管理 MCP 入口，为当前主 Agent 的连接绑定所有者身份。CLI 与 MCP 走同一套参数、状态和版本校验，操作直接使用已授予的权限执行。QQ、微信及其他来源的消息保留各自的发送者身份，按来源事件进入 Inbox。

| 拟议 MCP 工具 | 能力 |
| --- | --- |
| `harness_status` | 查看实际运行的宿主、版本、profile、模型、会话、就绪状态和最近故障。 |
| `harness_lifecycle` | 启动、停止、有序重启或取消当前运行。CLI 可在 Agent 离线时启动它。 |
| `harness_session` | 查看、新建、恢复会话，执行当前宿主声明支持的会话操作，例如上下文压缩。 |
| `bm_config` | 查看、修改或重置 Inbox、OneBot 和 DSH 启动配置。需要重启的变更使用托管操作回执。 |
| `harness_model` | 通过宿主读取模型目录并修改绑定会话的模型和推理等级。 |
| `harness_switch` | 选择已安装的宿主或版本，切换并验证就绪，也可请求恢复上一套有效配置。 |
| `harness_operation_status` | 按操作 ID 查询进度和最终结果，CLI 和重启后的主 Agent 都可读取。 |

托管进程执行生命周期操作，宿主适配器执行当前软件支持的原生命令，Inbox 执行暂停或恢复自动投递、查看面板和修改绑定。管理服务和操作记录归托管进程所有，Agent 退出后仍能从 CLI 查询。DSH Web 下，BotMosire 插件执行会话原生命令，也能主动尝试宿主内恢复。需要进程级处置时，插件向同一管理服务提交原因与当前实例标识，托管进程按实际状态接手。

自请重启、停止和需重启的配置变更先持久化操作，暂停新批次派发并返回操作 ID。托管进程在当前轮结束或到达收尾期限后回收旧进程。重启或切换只有在新实例就绪并建立或恢复绑定会话后才记为成功。Inbox 在此期间继续收消息。每次只执行一个会改变 Agent 进程状态的操作。切换失败时复用上一套已验证的配置和会话，记录失败及恢复结果。换回原宿主时用它自己的会话文件，跨宿主继续工作时从消息板取有界历史。

### 来源如何接入

来源启动后注册实例和能力。发布事件时提交来源实例、事件类型、来源内的稳定 ID、关联会话以及消息或产物引用。注册工具时声明输入、输出和权限范围，由主进程的工具库转发给健康的来源实例。来源重启后重新注册，旧实例的迟到结果按进程代次核对。工具执行超时时返回明确的失败或结果待确认，避免重复触发可能已发生的副作用。

OneBot 既发布 QQ 事件，也提供查群、查成员等工具，发送回执回写 Inbox。Xvfb 可以只提供打开工作区、等待窗口和截图等工具，也可以在订阅的窗口关闭或指定桌面任务结束时发布事件，按 Inbox 的规则决定是否唤醒 Agent。定时器或本地任务服务日后可以用同一契约接入。

## DSH Web 托管方案

托管进程直接启动 `dsh --profile botmosire-web --no-open`，使用专用的 `DSH_HOME` 和 Web profile。创建时可从官方 Web 模板初始化，再按已验证的部署清单和装配顺序装上 `billion-context`、`dsh-context`、其他日常插件和 BotMosire 宿主插件。`--from-default-profile web` 会重新生成目标 profile，正常启停只使用已有 profile。模板提供基础 bundle，插件清单、锁文件、必要的 Cordis 补丁和工作区预设一起作为部署配置维护。[DSH CLI Profile](https://github.com/deepseek-ai/deepseek-harness/tree/master/apps/cli/reference) · [DSH Web](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/bundle/web-app)

```text
Browser -------------------> DSH Web process
                             +-- bound Agent session
                             +-- existing plugins and presets
                             +-- BotMosire host plugin
                                      ^  |
                                      |  v
BotMosire supervisor ------> Inbox / control / MCP
```

- **会话和注入。** 网页端和 BotMosire 操作同一个 DSH Web 进程里的绑定会话。优先复用 bma3 的 `agents.get()`、`agents.resume()`、预设挂载和 `agent.followup()`。宿主插件通过本地连接接收 Inbox 批次，附上稳定消息 ID 与来源标记，经 DSH 原生队列注入。网页端人工输入占用会话时，宿主插件等下一次可注入再提交。宿主插件上报就绪、注入证据和终态，Inbox 持有绑定和投递状态，托管进程据此在重启后接续。首版验证采用 bma3 已有的 SSE 下发与回执思路。
- **管理和工具。** BotMosire 负责启动、监控、升级和重启 DSH。宿主插件实时上报 DSH 内部状态，执行原生动作和宿主内恢复，需要进程级处置时提交托管操作请求。DSH 插件从 BotMosire 工具目录注册原生 `bm_*`，与独立 stdio MCP 共用参数校验和命令入口。当前工具传输和就绪情况由桥接报告提供给托管进程。进程启动、桥接插件在线、会话恢复分别检查。bma3 的 `source: external` 可做回归基线，提取注入及预设适配时由 BotMosire 接手运行时生命周期和投递持久化。[DSH Web 客户端接入](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/client/connection)
- **压缩和升级。** 保留 bma3 的 `systemprompt.md` 和原生工作区 `AGENTS.md` 加载方式，由 `billion-context` 负责该会话的压缩，按预设验证有效的压缩配置。验收至少跑一次折叠，分别核对 DSH 会话中的来源标记及 Mock 上游实际收到的内容。插件换版先解析拟配置，核对包版本，再通过托管进程有序重启，检查插件、预设及会话绑定的恢复。旧版曾出现热重载停在旧运行时卸载后的故障，升级回执以会话与投递重新就绪为准。[billion-context 的 DSH 接入](https://github.com/ranxianglei/billion-context/blob/master/docs/clients.md#dsh-deepseek-harness)

### 已验证的边界

bma3 `docs/agents/STATUS.md` 记录了隔离的 DSH Web `0.2.2-rc.5` 联调。独立服务对接假 OneBot 和 Mock 模型，DSH 停机时仍可收消息，重启后同一会话接收积压并使用 MCP。强杀后外接插件的陈旧状态锁曾阻断无人干预恢复。另有 `billion-context@0.1.218` 的单独代理回归，使用该 Web 会话生成的基线，验证一次折叠后 Mock 模型仍收到工作区指令原文。

本轮用本机 DSH `0.2.2-rc.5`、本机 `billion-context@0.1.216`、`dsh-context@0.84.1` 和归档的 bma3 插件，在临时 `DSH_HOME` 分别装配 Web、ACP、SDK 并执行 `--dump-config`。四个第三方配置项在三种 profile 均可解析。Web 可匹配该补丁所指的四套预设，ACP 与 SDK 都对 `preset-standard`、`preset-ptc`、`preset-minimal` 和 `preset-cordis` 报出补丁目标缺失。这验证的是配置装配，当前沙箱的回环端口限制使新组合的浏览器、插件运行与真实模型联调留待原型验证。

## 其他宿主与 DSH 模式

| 候选 | 适用场景与验证点 |
| --- | --- |
| **DSH ACP** | 标准 stdio 控制面，适合无网页的外部编排和适配器测试。可以追加 bundle 或 patch，插件需要逐个核对宿主依赖和预设挂载。默认 profile 的配置变更通过重启生效，`session/resume` 针对持久化的非活动会话。保留作无 UI 对照。[ACP 协议](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/acp/acp) · [ACP Profile](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/bundle/acp-app) |
| **DSH SDK** | 需要更细的 DSH 会话事件与控制时，用原生 stdio JSON-RPC。SDK profile 有自己的工具和 MCP 配置。`sdk-minimal` 适合从更小配置开始。它们都有独立的启动与会话生命周期。网页与外部控制同用一个现有会话时，先走 Web 宿主插件这条路径。[SDK Profile](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/bundle/sdk-app) · [SDK 服务](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/sdk/server) |
| **OpenCode** | 首选替代候选。`opencode serve` 的前台服务同时提供 Web 与会话 API，服务端插件可处理会话和上下文钩子。`billion-context` 有 OpenCode 2.x 的原生接法，需按该版本配置插件入口。bma3 的 DSH 注入和预设需按 OpenCode 的会话 API、上下文钩子与工具机制适配。HTTP 提交响应只表示排入会话，以终态事件判断完成。[OpenCode Web](https://opencode.ai/docs/cli/web) · [服务端插件](https://opencode.ai/docs/build/plugins/server) · [billion-context 接入](https://github.com/ranxianglei/billion-context/blob/master/docs/clients.md#opencode) |
| **Pi** | SDK 或 `--mode rpc` 适合深度定制。SDK 提供会话恢复、工具注册和扩展，`agent_settled` 表示自动工作已结束。`billion-context` 有 Pi 原生接法，可评估社区 `pi-web-ui`，并验证 Web 与 BotMosire 共用一个服务端会话及原生扩展。[Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md) · [Pi Web UI](https://pi.dev/packages/pi-web-ui) · [billion-context 接入](https://github.com/ranxianglei/billion-context/blob/master/docs/clients.md#pi-pidev-coding-agent) |

此前在临时目录验证了 DSH `0.2.2-rc.5` 的 ACP 控制面。无密钥创建会话，强杀重启后通过 `session/list` 和 `session/resume` 恢复同一会话，关闭后正常退出。独立 ACP profile 的创建和重启也已验证。OpenCode `v2.2.0` 已核对本机 `serve --help`。Pi 的 SDK 和 RPC 已核对上游文档，本机安装受网络权限限制。

DSH `headless` 用于一次性任务验证。`billion-context` 还提供 `bili dsh` 启动路径，通过 `--patch` 挂载原生插件。首选组合把插件声明和版本写进专用 Web profile，由托管进程直接启动同一套配置。[DSH CLI Profile](https://github.com/deepseek-ai/deepseek-harness/tree/master/apps/cli/reference) · [billion-context 启动方式](https://github.com/ranxianglei/billion-context/blob/master/docs/clients.md#dsh-deepseek-harness)

宿主和模型独立选配。首轮用 DeepSeek V4.1 Flash，官方 API 模型 ID 为 `deepseek-flash`。先用同一模型对照 DSH 与 Pi，再验证一个非 DeepSeek 模型的工具回合。DSH 上游也提供 `dsh-llm-pi-ai` 多 provider 插件，可以单独评估在 DSH 内换模型。DeepSeek thinking 模式在涉及工具的后续请求里要求正确回传 `reasoning_content`，需实测多轮与恢复。宿主更替时从消息板的有界历史建立新会话，各宿主持有各自的原生会话文件。[DeepSeek 模型与定价](https://api-docs.deepseek.com/quick_start/pricing/) · [DeepSeek Thinking 模式](https://api-docs.deepseek.com/guides/thinking_mode/) · [DSH 多 provider 插件](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/llm/llm-pi-ai)

## 渠道与运行时选择

QQ 首先复刻 bma3 已走通的 OneBot 11 私聊和群聊文本路径，拿假 OneBot 做重连、去重、路由和异常回执测试。个人微信可调查腾讯维护的微信渠道插件及其后端协议，企业微信可用官方智能机器人长连接 SDK。实际接入前分别确认账号形态、能接收的会话范围、回复窗口、主动推送及媒体权限。新渠道通过适配器接入，并按其能力决定可用的收发操作。[腾讯微信渠道协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md) · [企业微信 Node.js SDK](https://github.com/WecomTeam/aibot-node-sdk)

建议以 Node.js LTS 和 TypeScript 写 BotMosire 自有进程。主要工作是 WebSocket、IPC、队列和状态转换，TypeScript 可以约束进程间契约。按 bma3 与新方案的同等负载衡量资源开销，同时统计单个来源和整棵进程树的内存与 CPU，计入多进程的固定开销。记录入站到落盘的 p95 延时、积压和长时间运行的变化。模型用 Mock 隔离网络波动，真实调用单独记录用量、缓存命中和每条有效回复的成本。出现可测瓶颈后再决定媒体转换或计算热点是否要用独立进程或其他语言实现。[Node.js 发行支持周期](https://nodejs.org/en/about/previous-releases)

## 首轮验证顺序

各阶段的实现任务、依赖和故障验收见 [BotMosire 开发计划](development-plan.md)。

1. **跑通进程骨架。** 单个入口拉起 Inbox、模拟 Agent 和测试来源。确认事件落盘、批次冻结、重复 ACK 以及来源同时注册工具和发布事件。
2. **跑通 QQ、DSH Web 和压缩。** 用独立 Web profile 装入 bma3 对照插件与 BotMosire 宿主插件。假 OneBot 的私聊和群聊点名进入消息板，唤醒网页可见的同一会话，再经受控出口回到原会话。覆盖网页关闭后继续唤醒、网页与 Inbox 交错输入、工作区指令跨压缩，以及账号路由、重连、去重和工具回执。
3. **验证管理权限和恢复。** 用用户 CLI 与主 Agent MCP 执行同一托管操作，验证授权一致，覆盖自请重启先返回操作 ID、重启后查询结果、宿主切换失败恢复。验证插件能上报故障并尝试会话或 MCP 恢复，进程失联时托管进程能独立接手。分别强杀 Agent、Inbox 和一个来源，验证积压和进程树能恢复，并核对平台已收到请求但回执未落盘时的状态。
4. **验证扩展边界。** 接入 Xvfb 的状态或截图工具及一项可选事件。用同一组消息、Web 会话、工具和恢复用例优先对照 OpenCode，再评估 Pi 和一个非 DeepSeek 模型。随后用经过授权的测试账号验证真实 QQ，并按实际渠道需求选择微信接法。

待原型决定的事项包括首发宿主、各宿主能提供的投递确认及恢复证据、SQLite 驱动、微信账号形态，以及是否导入 bma3 的历史消息和会话绑定。
