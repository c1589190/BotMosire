# BotMosire

BotMosire 旨在让一个全天候 Agent 在 QQ、微信和其他即时聊天平台收发消息。它沿用 bma3 的 OneBot 式接入和复用成品 Agent 的思路，允许自定义什么时候唤醒 Agent、它能用哪些工具，以及如何交给外部守护进程托管。

首版设计采用一个统一托管进程，管理一个 Inbox、一个 Agent 和多个来源进程。Inbox 保管消息板并向已绑定的 Agent 会话推送，来源可以发布事件、注册工具或兼做两者。建议用 Node.js 上的 TypeScript 实现 BotMosire 自有进程。首个宿主方案是 DSH Web 独立 profile，通过宿主插件接入 Inbox，保留现有的上下文插件和网页端；同时支持显式选择 Pi TUI 宿主。首测渠道用 OneBot 11，模型暂用 DeepSeek V4.1 Flash。

主 Agent 以实例所有者的身份行动，拥有与用户相同的操作权限。它可以用托管进程提供的 MCP 工具管理自己的 harness，包括重启和切换宿主。

- [项目约定和 OpenSpec 文档规则](AGENTS.md)
- [核心开发目标与责任原则](docs/architecture.md#核心开发目标)
- [开发计划与各阶段验收](docs/development-plan.md)
- [进程架构与首轮验证计划](docs/architecture.md)

## 运行第一阶段原型

需要 Linux、Node.js 24 或更新版本，以及 `flock`。原型使用模拟来源和模拟 Agent，数据默认保存在 `.botmosire/`。

```bash
npm ci
npm run build
npm run botmosire -- run
```

在另一个终端提交事件并查看运行状态。同一个来源事件 ID 重复提交时会返回已有记录。

```bash
npm run botmosire -- mock publish event-1 '你好，BotMosire'
npm run botmosire -- status
npm run botmosire -- mock tool mock.info
```

用 `run --manual-agent` 可以让批次停在已接受状态，通过 `mock finish` 完成本轮。`mock agent-stop` 和 `mock agent-start` 用于验证 Agent 离线期间 Inbox 仍可接收消息。可在命令前传入 `--data-dir PATH`，让两端使用同一个私有运行目录。

`npm test` 从正常 CLI 入口验证单实例、入站去重、批次冻结，以及强杀 Agent 或托管进程后的恢复。

## 接入 DSH Web

为 DSH 准备独立的私有目录，并用该 profile 的 Web 界面先创建会话。记下会话 ID，然后退出这次手动启动的 DSH。

```bash
export DSH_HOME="$PWD/.botmosire/dsh-web"
(umask 077; mkdir -p "$DSH_HOME")
dsh --profile web
```

首次桥接请使用一套与模拟原型分开的数据目录。同一 Inbox 数据目录固定绑定同一个会话。

```bash
npm run botmosire -- --data-dir .botmosire/web-runtime run \
  --dsh-home "$DSH_HOME" --dsh-session YOUR_SESSION_ID --dsh-port 3080
```

托管进程加载桥接插件，通过 DSH 工具注册表提供 `bm_*`。恢复的会话和新会话使用相同名称，例如 `bm_harness_status`、`bm_qq_send` 和 `bm_debug_reply`。下文的独立 stdio MCP 名称可按同一规则使用，`bm_config` 已经带有前缀。较旧的宿主可经 MCP 管理器接入。

用同一个 `--data-dir` 执行 `mock publish EVENT_ID MESSAGE` 可以向绑定会话投递。运行 `status` 查看 `processes.agent.report.toolsTransport` 和 `toolsReady`。启动输出中的 Web 地址按 DSH 原生方式访问。

## 接入 Pi TUI 宿主

Pi 宿主与 DSH 并列，通过 `--pi-session` 显式选择。它用实例私有的 tmux 服务运行真实 Pi TUI，并由 BotMosire 扩展桥接 Inbox、原生工具、调试问答和 QQ 工具；SSH 可以用 `pi attach` 连接正在处理消息的同一个 Pi 进程，断开后继续运行。完整运行说明、验收记录和能力边界见 [Pi 宿主适配说明](docs/pi-host.md)。

准备专用私有配置目录和已落盘会话（需要 Pi 1.10.x 或 1.11.x 与 tmux；会话文件必须已经有 user/assistant 消息，BotMosire 不会静默新建）：

```bash
mkdir -p .botmosire/pi-agent .botmosire/pi-workspace .botmosire/pi-sessions
chmod 700 .botmosire/pi-agent .botmosire/pi-workspace .botmosire/pi-sessions
# 在 .botmosire/pi-agent/models.json 配置模型和认证后创建会话
cd .botmosire/pi-workspace
pi --agent-dir ../pi-agent --session-dir ../pi-sessions --session-id botmosire-main -p '初始化会话' --offline
cd ../..
```

```bash
botmosire --data-dir .botmosire/pi-runtime run   --pi-session .botmosire/pi-sessions/<file>.jsonl   --pi-agent-dir .botmosire/pi-agent --pi-cwd .botmosire/pi-workspace   --onebot-config .botmosire/onebot.json
botmosire --data-dir .botmosire/pi-runtime pi attach
```

`run` 会拒绝混用 `--dsh-session`/`--pi-session`/`--manual-agent`，并在 Pi 缺失、版本不兼容、会话损坏或工作目录不匹配时给出诊断且不退回 mock。绑定记录宿主类型、稳定 ID 与规范路径（`pi:<id>`），同一会话文件跨数据目录互斥。Pi 使用私有 tmux socket 和 `pi-owner.json`；Supervisor 被强杀后会验证实例所有权与心跳再接管，否则先回收旧宿主。管理期内 `/new`、`/resume`、`/fork`、`/clone`、`/tree` 被保护取消，`/reload` 替换扩展，`/quit` 触发宿主重启。

投递采用 `custom_message` 携带 `batchId/recovery`，终态写入 `botmosire-turn` 条目并先保存到 `pi-evidence/` 再幂等完成 Inbox。不确定的注入或缺少终态时进入暂停，不自动重放：

```bash
botmosire --data-dir DIR inbox delivery status
botmosire --data-dir DIR inbox delivery resume '{"batchId":"...","generation":"...","recovery":0}'
botmosire --data-dir DIR harness cancel
botmosire --data-dir DIR harness model get
botmosire --data-dir DIR harness restart REQUEST_ID
```

`bm_*` 工具、`debug ask/reply`、`inbox_panel/ack`、QQ 发送与引用/图片工具、插件热加载、记忆上下文同步和指标继续使用同一管理接口。Pi 支持忙碌时排队切换模型、健康查询和可选的自动回退。DSH 专用的 preset 和 `dsh` 配置范围仍受限。Pi 的系统提示词、工作区指令、`harness_upgrade` 与宿主回退见 [Pi 操作手册](docs/pi-host.md#操作手册)。

`status`、`bm_harness_status` 和可信 QQ `/debug` 的简报包含 `responsiveness`：即时就绪数量与最老等待、低优先级积压、当前批次类型/入批等待、当前阶段/进展序号/静默时间、工具耗时和最近批次摘要。Pi 扩展按代次和批次上报生成开始、首次/末次非空增量、工具起止和可见重试；心跳只表示连接存活，不刷新进展。旧桥接缺少进展能力、桥接失联或数据陈旧时显示未知并保留队列数据，不据此自动取消。

Pi 默认启用停滞条件取消。`inbox` 配置新增 `stallMode`（默认 `cancel`，设为 `observe` 后只告警）、`stallWaitSeconds`（默认 60，即时就绪等待阈值）和 `stallSilenceSeconds`（默认 180，生成连续静默阈值）。只有即时消息仍就绪且达到双阈值，才会按当前代次、批次和进展序号向扩展请求一次条件取消；工具执行、重试退避、压缩、人工输入和无法判明的阶段均排除。取消受理后等待匹配的 `botmosire-turn` 终态并按实际结果幂等结算，30 秒仍无终态证据则进入待恢复提示（保留原批次，不重复注入或取消）。核查会话条目、`pi-evidence/` 和 `qq operation-status` 后，用当前暂停的批次、代次和恢复轮次执行 `inbox delivery resume`。随时可退回观察模式：

```bash
botmosire --data-dir DIR config update inbox '{"stallMode":"observe"}'
botmosire --data-dir DIR inbox delivery status
```

## 向 Bot 提问调试

在 BotMosire 所在机器上，对绑定 DSH Web 会话的运行目录执行 `debug ask`。远程调试可以通过 SSH 运行同一命令。默认等待 120 秒，可用 `--timeout` 设置 1 至 600 秒。返回的 JSON 包含请求 ID、状态和答案。

```bash
npm run botmosire -- --data-dir .botmosire/web-runtime debug ask '汇报当前会话状态和最近一次故障'
npm run botmosire -- --data-dir .botmosire/web-runtime debug ask \
  --no-wait --timeout 180 --request-id check-inbox 'Inbox 目前有什么积压？'
npm run botmosire -- --data-dir .botmosire/web-runtime debug get --wait check-inbox
npm run botmosire -- --data-dir .botmosire/web-runtime debug list --limit 10
```

调试问题经 Inbox 送入原会话。正在执行的回合结束后，队列优先处理调试提问。DSH Agent 调用 `bm_debug_reply`，传入 `requestId` 和 `text`，将答复写回本地。`debug get` 可查看 `PENDING`、`ANSWERED` 或 `EXPIRED`，即使托管进程已退出也能查询。提交结果不确定时，用同一个请求 ID、问题和时限重试。调试问题与答复保存在该实例的私有数据库中。Agent 可用 `bm_debug_history` 按提问时间倒序查看问题和答复预览，默认 5 条，`limit` 支持 1 至 30。每条最多显示问题前 160 个字符和答复前 400 个字符。

## 性能监控与 QQ 状态命令

`botmosire status` 和 DSH 工具 `bm_harness_status` 带有最新监控快照与 `responsiveness` 诊断。`botmosire metrics [SAMPLES]` 和 `bm_metrics` 可读取短期趋势和最近最多 200 个批次摘要（`batches`）。Linux 上每约五秒采一轮，保留最近 120 个样本。进程分为 BM、Inbox、来源和 Agent，采样覆盖各组的子进程。RSS 按进程相加，可能包含共享页。CPU 百分比以单核 100% 为单位。用 `timings` 查看落盘、排队、Agent 回合和 OneBot 出站耗时。低优先级排队单独统计。批次摘要记录排队、回合耗时、最大生成静默间隔、工具耗时和结算结果；只有能可靠关联批次的发送操作才记录首发耗时，无发送时为空，且不包含消息正文、工具参数或凭据。异机 LLBot 的连接状态从 OneBot 读取。

给自己的 QQ 账号授予私聊 `/debug` 查询权限后，向 Bot 发送这条命令即可读取简报。DSH 停机也能查询。Agent 可通过 `bm_config` 的 `debug` 范围管理名单，CLI 使用同一配置。多个登录账号可分别使用 `{ "account": "10001", "user": "10002" }`。恢复默认设置会清空可信名单。

```bash
botmosire --data-dir DIR config update debug '{"trustedUsers":["10002"]}'
botmosire --data-dir DIR config get debug
botmosire --data-dir DIR metrics 12
```

整体服务故障由部署的 systemd 单元处理。Linux 可用 `Restart=on-failure` 和 `KillMode=mixed` 清理旧进程组并重启 BM。托管进程也会尝试恢复持续失联的 DSH 桥接。状态报告保持新鲜的长回合可以继续运行。[systemd 服务配置](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html#Restart=)

## Node 插件与 Inbox HTTP

本地插件是由实例所有者控制的 JavaScript 文件，在 BM 进程的 Worker 线程中以该用户身份运行。导出 `activate(ctx)`，可返回用于卸载的同步或异步释放函数。启用列表保存在当前实例内，CLI 可用 `plugins list` 检查。Agent 用 `bm_plugins` 查询和管理。动态工具在 DSH 中显示为 `bm_plugin_<插件名>_<工具名>`，插件名里的连接符会转换为下划线。

```js
export function activate(ctx) {
  return ctx.tools.register({
    name: 'notify',
    description: 'Publish a notification to the Inbox.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, text: { type: 'string' } },
      required: ['id', 'text'],
    },
  }, ({ id, text }) => ctx.inbox.publish({ id, text }));
}
```

`ctx.inbox.publish()` 返回 `sequence` 和 `duplicate`。插件 ID 和可选 `channel` 共同确定事件来源，使用相同 `id` 重试会返回原回执。可用 `delivery` 选择 `wake`、`digest` 或 `record`。`ctx.inbox.status()`、`panel(query)` 和 `ack(selection)` 复用现有 Inbox 命令。`ctx.onebot.subscribe(handler)` 订阅已落盘的实时 QQ 事件，`ctx.onebot.call(name, args)` 调用已有的 `qq_*` 工具，包括查询和使用操作 ID 的出站动作。注册和订阅都会返回撤销函数。

```bash
botmosire --data-dir DIR plugins load '{"id":"sample","entry":"/absolute/path/notify.mjs"}'
botmosire --data-dir DIR plugins reload sample
botmosire --data-dir DIR plugins unload sample
```

HTTP 适配器是随包提供的插件入口 `inbox-http`。把以下配置保存为仅所有者可读的 `inbox-http.json`，为每个发布者设置单独的凭据。默认绑定回环，异机网页后端可经现有 HTTPS 反代访问。端口设为 `0` 时，可用 `plugins list` 读取实际地址。

```json
{
  "id": "web",
  "entry": "inbox-http",
  "config": {
    "host": "127.0.0.1",
    "port": 3090,
    "publishers": [
      { "id": "feedback", "token": "REPLACE_WITH_A_RANDOM_PUBLISHER_TOKEN", "delivery": "wake" }
    ]
  }
}
```

```bash
botmosire --data-dir DIR plugins load @inbox-http.json
curl --fail-with-body http://127.0.0.1:3090/v1/inbox/events \
  -H "Authorization: Bearer ${BM_INBOX_TOKEN}" \
  -H 'Content-Type: application/json' \
  -d '{"id":"feedback-42","text":"网页收到一条新反馈"}'
```

HTTP 202 表示已落盘，HTTP 200 表示重复提交并返回原序号。HTTP 503 可用同一个事件 ID 重试。发布优先级由该凭据绑定的配置控制。卸载 HTTP 插件会关闭监听，已接受事件按 Inbox 策略投递。

## 接入 QQ OneBot 11

在 OneBot 服务启用正向 WebSocket，选择同时提供事件和 action 的地址。创建仅所有者可读写的配置文件，例如 `chmod 600 .botmosire/onebot.json`。将下面的地址、账号和测试会话改成实际值，按服务配置填写 `token`。

```json
{
  "url": "ws://127.0.0.1:3001/",
  "account": "10001",
  "peers": ["private:10002", "group:10003"],
  "settleMs": 300
}
```

`peers` 约束入站、出站和按会话读取。省略时接入该账号的所有会话。`readOnly: true` 停用 QQ 写操作。`settleMs` 控制非点名消息进入调度前的等待时间，默认 0 毫秒。多账号部署使用 `{"accounts":[...]}`，其中每个连接都要填写唯一的 `account`。Agent 按目标或消息序号选择账号。多个账号可用且调用未携带消息序号时，须传入 `account`。

```bash
npm run botmosire -- --data-dir .botmosire/web-runtime run \
  --dsh-home "$DSH_HOME" --dsh-session YOUR_SESSION_ID \
  --onebot-config .botmosire/onebot.json

npm run botmosire -- --data-dir .botmosire/web-runtime qq recent 10
npm run botmosire -- --data-dir .botmosire/web-runtime qq directories
npm run botmosire -- --data-dir .botmosire/web-runtime qq reply req-1 42 '收到'
```

私聊、群里点名以及群内引用该实例已确认发出的消息照常调度。

机器人在 QQ 群成功发言后，同账号同群的对话对象有 180 秒跟进时间，其他群友有 90 秒（均含边界）。依次按机器人引用的消息、单独 @ 的成员、回复所用消息序号、当前即时批次中该群唯一的发言人确定对象。无法确定时全群按 90 秒计算。普通消息基础分 300，初始加成分别为 800 和 400，每 90 秒减半，总分达到 500 即时入队。明确引用或 @ 别人的消息不靠加分唤醒。点名和引用机器人仍正常唤醒。

仅靠加分推送的消息逐条标注 `[自动·对话对象，按需跟进]` 或 `[自动·群聊背景，默认静默]`。每次成功发言重新计时，群友发言不会续期。重启保留剩余时间，之前积压的消息保持原档，合并等待和批次调度不变。

其余普通群消息默认进入低优先级队列，一次等待两小时，并在一个简要批次里投递当时积压。新消息到达和托管进程重启都保留原截止时间。两轮低优先级注入之间至少间隔两小时。可用 `run --low-priority-interval SECONDS` 调整，或用 `off` 只留待手动查阅。改版前静默保存的消息仍可从历史查阅。

DSH Agent 用 `bm_qq_reply` 携带消息序号回复原会话。通过 `bm_qq_send` 指定账号和目的会话，可以主动发送。两个工具均支持纯文本或有序消息段。引用使用被引用消息的本地序号，`at` 使用 QQ 号，图片使用运行 BotMosire 的机器上的绝对路径。

```bash
botmosire --data-dir DIR qq message '{"operation":"picture-01","sequence":42,"parts":[{"type":"reply","value":"42"},{"type":"text","value":"这是配图"},{"type":"image","value":"/absolute/path/example.png"}]}'
botmosire --data-dir DIR qq operation-status picture-01
```

用 `bm_qq_operation_status` 按操作 ID 查询发送、撤回、上传或管理结果。回执保留上游 `retcode`、`diagnostic.message`、`diagnostic.wording` 及可用的动作、阶段和时间。会对易暴露凭据的内容做脱敏。上游仅返回 `1200` 时，具体原因仍需结合上游日志核对。`UNKNOWN` 表示无法确认是否已发送。用原操作 ID 查证，重复提交只返回已存回执。撤回使用 `bm_qq_recall` 与已确认出站消息的本地序号。转发使用 `bm_qq_forward`，传入目标和消息序号列表。

`qq_source_status` 查询连接与账号，`qq_capabilities` 展示提供者版本、能力探针和已知动作的工具映射。`qq_contacts`、`qq_groups` 和 `qq_group_members` 返回可用于后续操作的目录；兼容入口 `qq_directories` 仍返回好友和群的数量。

更换 Bot 自己的 QQ 头像可用 `bm_qq_manage`，动作传 `set_qq_avatar`，`params.file` 传 BotMosire 所在机器上的图片绝对路径。BM 将图片内容交给 LLBot 并保存操作回执。

真实私聊、群聊、DSH Web 和故障恢复的结果见 [OneBot 真机验收](docs/onebot-live-acceptance.md)。

### 查看待办与会话历史

BM 统一生成交给 Pi 与 DSH 的 Inbox 文本，新消息不再逐行注入 JSON。连续同会话共用标题，切换账号或会话会重写标题；当天显示时分，跨日加月日。群内优先显示群名片，其次昵称，缺失时只显示 QQ 号。例如：

```text
[QQ 111 群 333]
[20:08] #1024 小林(222)：[@我] 对比一下[图:2]和[图:4]
[20:09] #1025 张三(444)：[引用#1024] 这是昨天拍的吧
```

`#1024` 是本地序号，`[图:2]` 的 2 是原始消息段下标，可直接传给 `qq_media_view`。引用目标已在前文时只标序号，否则如 `[引用#1024 我：重启后再试一下]`，附发送者和最多 20 码点的单层摘录；撤回目标不展示原文，无法定位显示 `[引用未收录]`。即时 QQ 可变正文按 Unicode 码点计，每条最多 800、每批最多 6000，超长显示 `…[省略N字]`；序号、关系提示和附件定位另计。低优先级摘要保留批次 ID、总数和最近 12 个会话各自的最新预览（每条 120 码点），标题显示整批的直接点名条数或“无直接点名”。展示裁剪不修改入库记录。普通批次 ID 留在投递元数据，旧会话不重写。升级或回退时请同步更新 BM 与桥接，出现 `PI_INBOX_BRIDGE_UPDATE_REQUIRED` 或 `DSH_INBOX_BRIDGE_UPDATE_REQUIRED` 时更新对应宿主桥接后再投递。

使用同一个 `--data-dir` 查询运行中的实例。`inbox panel` 按来源和会话摘要待办，并优先给出直接点名。用 `--mentions` 取精简点名清单，按 `nextCursor` 翻页。清单包括消息序号、已知时间和发送者。普通低优先级摘要也会给出批次 ID，用 `--batch` 可单独查看本批待办。

```bash
node dist/cli.js --data-dir .botmosire/web-runtime inbox panel 20
node dist/cli.js --data-dir .botmosire/web-runtime inbox panel 50 --source onebot:ACCOUNT --kind group --peer GROUP --mentions
node dist/cli.js --data-dir .botmosire/web-runtime inbox ack REVISION
node dist/cli.js --data-dir .botmosire/web-runtime inbox ack REVISION --range-from 2 --range-to 9
node dist/cli.js --data-dir .botmosire/web-runtime inbox ack --sequences 42,57,77
node dist/cli.js --data-dir .botmosire/web-runtime inbox ack-scope --through SEQUENCE --source onebot:ACCOUNT --kind group --peer GROUP --mentions
node dist/cli.js --data-dir .botmosire/web-runtime qq history ACCOUNT group GROUP --limit 10
node dist/cli.js --data-dir .botmosire/web-runtime qq quote SEQUENCE 3
```

带 `revision` 的确认只处理该页，仅传 `revision` 即确认整页，也支持选择位置、区间和消息序号。按消息序号确认时可跨页选择。需要一次确认整个来源时，使用 `ack-scope` 加上面板返回的 `through` 和所需的过滤条件，覆盖该上界内的匹配待办。之后到达的消息继续排队。`through` 是全局序号上界，筛选结果为空时也可能非零。`ack-scope` 回执的 `remainingCount` 统计相同过滤条件下仍待处理的消息，包括上界之后的新消息。版本冲突时重新读取面板。MCP 对应使用 `inbox_panel`、`inbox_ack` 和 `inbox_ack_scope`。

历史包含本实例保存的入站消息和已确认的出站消息。默认从最新开始。翻页用 `--before` 和上一页的 `nextCursor`，按升序读取用 `--after`。引用查询在同一账号和会话里定位原消息，返回其前后的消息。升级时补录的旧发送回执按本地补录顺序排列。Agent 可用 MCP `qq_history` 和 `qq_quote` 执行同样的操作。

同账号的 `message_sent` 或自发 `message` 只进入历史和搜索，私聊需要提供 `target_id` 或 `peer_id`。`qq.origin` 的 `onebot` 表示网关观察到的出站，`botmosire` 表示已与本地成功发送记录关联。发送回执与回显按账号、会话和消息 ID 去重。网关未上报的消息可用 `qq_remote_history` 按需导入。旧记录可能没有来源字段。

### 聊天记录：先浏览，再取原文

`qq_history`、`qq_recent`、`qq_message_get`、`qq_quote`、`qq_search`、`qq_mentions`、`qq_remote_history`、`qq_forward_view` 支持 `view: "compact"` 和 `view: "full"`。Pi、DSH 原生工具名加 `bm_` 前缀。默认保留原完整返回；精简模式返回 `text` 聊天记录（每条可变正文最多 120 个 Unicode 码点）及相应分页、引用或导入信息，不重复附上原始消息数组。`qq_search` 旧的 `compact: true` 仍是**结构化**预览，不与 `view` 同传。

```bash
botmosire --data-dir DIR qq history 111 private 222 --limit 1 --view compact
botmosire --data-dir DIR qq history 111 private 222 --limit 1 --before 2 --view compact
botmosire --data-dir DIR qq message-get 1 --view compact --context 3
botmosire --data-dir DIR qq message-get 1 --view full
botmosire --data-dir DIR qq search '{"account":"111","segmentTypes":["image"],"view":"compact"}'
```

浏览时优先选 `compact`，核对原始段再取 `full`。示例假设首页 `nextCursor` 为 2，下一页选中的消息是 `#1`。`qq_message_get` 可传 `context: 1…10`，一次读取该消息和同会话前后各最多 N 条；精简模式标出 `[目标]`，完整模式附加 `before` 和 `after` 数组。默认或传 0 只返回单条。查不到序号时会提示最大本地 QQ 序号或空库；序号可能有空缺，请从查询结果选取。本地历史向前翻用 `--before`，升序用 `--after`。`qq_remote_history` 的 `nextCursor` 是平台字符串，`平台ID` 不是本地序号；显式导入才返回 `stored`。合并转发精简视图保留节点号、`nextOffset` 和顶层 `attachments[].ref`，无需再读完整页即可打开附件。

`qq_mentions` 按账号、会话或时间回查点名，包含已结束 Inbox 批次中的记录。`qq_search` 支持按会话、关键词、批次、发送者 `sender`、消息段类型 `segmentTypes`（列表内任一匹配）和时间上限 `until` 查消息；`since`/`until` 使用毫秒区间 `[since, until)`，缺失发送时间时使用接收时间，所有条件在按序号分页前生效。例如 `qq search '{"account":"111","kind":"group","peer":"333","sender":"222","segmentTypes":["video"],"limit":10}'` 定位某人最近的视频。传 `compact: true` 返回最多 120 个 Unicode 码点的正文预览、会话、发送者、时间、段类型和序号，省略原始消息段；用 `qq_message_get` 按序号回查完整内容，省略新参数时保持原返回契约。`qq_remote_history` 读取提供者历史，传入 `import: true` 会保存本地副本。重复导入会去重，历史回补不会触发 Inbox 投递。

`qq_events` 按本地序号列出 OneBot 通知和请求。对收到的好友或群请求，Agent 可用 `qq_request_decide` 按序号审批或拒绝。`qq_manage` 列出支持的账号、好友、群公告和群管理动作。

### 打开 QQ 图片、合并转发和群文件

用 Inbox 或历史里的消息序号和附件下标打开图片。附件、转发节点和节点中的图片段从 `0` 开始编号，长图分片从 `1` 开始。

```bash
node dist/cli.js --data-dir .botmosire/web-runtime qq image SEQUENCE SEGMENT
node dist/cli.js --data-dir .botmosire/web-runtime qq image SEQUENCE SEGMENT --part 2
node dist/cli.js --data-dir .botmosire/web-runtime qq forward SEQUENCE SEGMENT --limit 10
node dist/cli.js --data-dir .botmosire/web-runtime qq forward '{"sequence":42,"segment":0,"forwardPath":[{"node":2,"segment":1}]}'
node dist/cli.js --data-dir .botmosire/web-runtime qq file '{"group":"10003","fileId":"FILE_ID"}'
```

在 DSH 中用 `bm_qq_forward_view` 查看转发，条目中的 `attachments[].ref` 可以原样传给工具。子转发传回 `bm_qq_forward_view`，图片传给 `bm_qq_media_view`，文件和视频传给 `bm_qq_file_view`。子转发支持最多四层路径。直接用消息序号打开群文件时，BotMosire 会按消息中的群号和文件 ID 向 OneBot 取下载地址。也可以传入目录项的 `ref` 或直接传 `group` 和 `fileId`，有多个 QQ 账号时再传 `account`。每个文件或视频最多 8 MiB。

图片保存在私有运行目录的 `media/`。查看合并转发中的图片时，直接传入 `qq_forward_view` 返回的图片 `ref`。对支持分片的长图，`split: "preview"` 或 `--split preview` 只返回一张缩略图和 `parts` 总数，再传 `part` 从 1 开始按需取高清切片。安装 `ffmpeg` 和 `ffprobe` 后，高度超过 1600 像素且高于宽度的图片默认附带已生成的 `partPaths`，可以按顺序交给 DSH 的 `read_image`。用原图的 `path` 可直接阅读，传 `split: "never"` 或 CLI 的 `--split never` 可跳过分片。[OneBot 图片接口](https://github.com/botuniverse/onebot-11/blob/master/api/public.md#get_image-%E8%8E%B7%E5%8F%96%E5%9B%BE%E7%89%87)

`qq_upload_file` 把本地文件上传到私聊或群文件目录。群文件和相册可通过目录工具查看，部分改动通过 `qq_manage` 执行。`qq_provider_transcribe` 调用提供者的单语音消息转写。

### 读取和转写 QQ 语音

`qq voice SEQUENCE SEGMENT` 通过 OneBot 获取指定语音，用 `ffmpeg` 转为本地 WAV。安装 `ffmpeg` 后，可用返回的 `path` 播放或交给已有的宿主工具。MCP 入口为 `qq_voice_view`。OneBot 服务与 BM 分开部署时，语音应有可访问的 QQ 下载地址，或由服务返回音频字节。SILK 原件可由支持 `get_record` 的服务转为 WAV。

`qq transcribe SEQUENCE SEGMENT` 或 MCP `qq_transcribe` 会把选中的音频发给 DeepSeek ASR，成功结果会缓存。给 BotMosire 进程配置 `BOTMOSIRE_ASR_API_KEY` 或 `DEEPSEEK_API_KEY` 后使用。服务返回文本和时长，另有语言字段时一并返回。[DeepSeek ASR 接口](https://api-docs.deepseek.com/api/asr/)

## Agent 记忆与会话摘录

Agent 用 `memory_write` 主动记下事实或偏好，用 `memory_search` 按标签和关键词找摘要，再用 `memory_view` 按 ID 看正文、来源和引用。`memory_rate` 支持 `useful`、`useless` 和 `mute`。静音条目仍能按 ID 查看。`memory_write` 也支持将数据目录下 `downloads/` 或 `media/` 内的 UTF-8 文本整份导入，最长 1 MiB。记忆正文按需读取。

`memory_context` 从 DSH 桥维护的会话副本读取。每个会话保留最近 200 条用户消息、Agent 消息和工具结果的副本。默认读当前绑定会话，当前会话还没有副本时读最近的归档。目录保留旧版的 `entries`、`last_seq` 和 `gaps`，详情用 `view` 指定事件序号，`export: "txt"` 写到数据目录内的 `exports/`。

```bash
botmosire --data-dir DIR memory write '{"text":"例会固定在周二","tags":"例会 排期","source_kind":"user_said"}'
botmosire --data-dir DIR memory search '{"query":"例会","limit":10}'
botmosire --data-dir DIR memory view '{"id":1}'
botmosire --data-dir DIR memory context '{"export":"txt"}'
```

已有 bma3 数据时，在升级后的 BM 第一次创建 `memory.db` 前，停止目标 BM，再显式导入。命令从 bma3 的 SQLite 库做快照，含已提交的 WAL 数据，保留原来的记忆编号、权重、访问计数及 DSH 摘录。来源为旧消息板的记录保留 `source_ref`，并标记 `source_namespace: "bma3"`。目标目录已有 `memory.db` 时，命令会拒绝覆盖。新实例无需导入，首次使用时建库。

```bash
botmosire --data-dir DIR memory import-bma3 /path/to/bma3/memory.db
```

## Agent 重启 DSH 与应用预设

`harness_lifecycle` 的 `restart` 操作让 Agent 一次提交重启请求。BotMosire 返回操作 ID，等绑定会话当前轮结束并确认已落盘后，只重启 DSH。这个 DSH 进程的 Web 客户端会重连。Inbox 和来源继续收件，新批次等原会话和 MCP 恢复后再投递。通过 `harness_operation_status` 查询结果。自带 UUID 重试同一请求时会返回已有操作。

```bash
botmosire --data-dir DIR harness restart
botmosire --data-dir DIR harness operation OPERATION_ID
```

`harness_preset` 的 `list` 会显示 DSH 原生预设、会话原预设和当前生效预设。通过 `use` 选择已注册预设，或通过 `reset` 恢复原预设。两者均返回操作 ID。BotMosire 用同一 DSH 会话加载选定的组合，恢复失败时尝试切回上一套。应用范围是 BotMosire 绑定的会话，DSH Web 的历史预设标签可能仍显示会话创建时的预设。

```bash
botmosire --data-dir DIR harness preset list
botmosire --data-dir DIR harness preset use cordis
botmosire --data-dir DIR harness preset reset
```

`cordis` 是 DSH 原生 Creator 预设。也可以在 DSH Web 另开 Creator 会话，用原生工作流安装插件或创作自定义预设，再用 `harness_preset use` 把它应用到 Bot 会话。希望保持原人设时，在 DSH 中基于原预设创建副本并添加所需的 Creator 工具，再选择该副本。Agent 使用者与所有者 CLI 共用管理接口。[DSH Creator 与原生预设](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-agent-preset/README.md) · [DSH 插件管理](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/boot/plugin-manager/README.md)

## DSH 收件箱错误恢复

绑定会话刚收到一批 Inbox 预览时，如果 DeepSeek 官方模型返回 `Content Exists Risk`，桥接会用批次编号通知替换本次预览，并让 DSH 重试一次。原消息保存在 Inbox 和 DSH 原生事件记录里，再次被拒绝时自动投递会暂停，收件和面板查询继续可用。暂停会跨进程重启保留，手动在 DSH Web 对话仍可操作。处理故障后恢复投递，系统会继续处理后续批次。

```bash
botmosire --data-dir DIR inbox delivery status
botmosire --data-dir DIR inbox delivery resume
```

主 Agent 在 DSH Web 可调用 `inbox_delivery`，参数 `action` 为 `status` 或 `resume`。状态包含暂停的批次 ID。QQ 批次可用 `qq search '{"batchId":"批次 ID"}'` 或 `qq_search` 按该 ID 回查原消息。

## 在线配置

`bm_config` 和 CLI 均支持 `describe`、`get`、`update`、`reset`。按 `inbox`、`onebot` 或 `dsh` 选择范围。一次提交可修改同组多个字段。读取会返回修订号，更新或重置可带上刚读到的修订号以发现并发修改。重置恢复启动参数或 OneBot 启动配置文件提供的基线。

```bash
botmosire --data-dir DIR config describe inbox
botmosire --data-dir DIR config get inbox
botmosire --data-dir DIR config update inbox '{"lowPriorityIntervalSeconds":1800}'
botmosire --data-dir DIR config update inbox '{"lowPriorityIntervalSeconds":null}'
botmosire --data-dir DIR config reset inbox
botmosire --data-dir DIR config update dsh '{"port":3081}'
```

Inbox 范围还支持 `stallMode`（`observe` 或 `cancel`）、`stallWaitSeconds` 和 `stallSilenceSeconds`；更新可只提交要改的字段，旧版本保存的只含 `lowPriorityIntervalSeconds` 的配置会按默认值补齐。重置恢复启动参数基线并回到 `cancel`、60 秒等待和 180 秒静默阈值。阈值含义、未知阶段识别、待恢复处置和退回观察模式的步骤见 [Pi 操作手册](docs/pi-host.md#响应性诊断与停滞恢复)。Inbox 用新间隔重算未投递的低优先级消息。间隔设为 `null` 时，积压仍在面板里。已生效的策略由运行目录持久保存。DSH 的 `home`、`profile` 和 `port` 由托管重启应用。请求先返回操作 ID，随后可用 `harness_operation_status` 或 `harness operation` 查询恢复结果。

OneBot 更新传入 `accounts` 列表。对保留的账号只填账号 ID 和要改的字段，其余沿用现值。只有一个现有账号且只提交一项时，也可省略账号 ID。改变 `peers`、`readOnly` 或 `settleMs` 时沿用连接，改变连接信息时先验证候选登录。空列表停用 OneBot。查询只展示连接来源及是否已配置凭据。给带凭据的 CLI 配置文件设为仅所有者可读，并用 `config update onebot @FILE` 提交。

## 当前会话的模型和思考等级

`harness_model` 支持 `get`、`list`、`set`、`restore`，作用于 BotMosire 绑定的 DSH 会话。模型 ID 和思考档位以 `list` 返回的 provider 目录为准。只传 `reasoningEffort` 时沿用当前模型，该字段为 `null` 时恢复适配器默认档位。切到不同模型且省略档位时，使用目标模型的默认档位。忙碌时切换提供者或模型默认在下一轮应用。确实需要当前轮下一步应用时，传入 `apply: "immediate"`。

```bash
botmosire --data-dir DIR harness model get
botmosire --data-dir DIR harness model list
botmosire --data-dir DIR harness model set '{"reasoningEffort":"medium"}'
botmosire --data-dir DIR harness model restore
```

回执的 `next` 是当前选择，`pending` 是等待新回合的选择，`lastUsed` 是最近一次已记录请求的配置。`activation` 标明何时应用，`saved` 表示已落盘，包括等待下一轮的选择。分阶段升级时，现有模型操作和统计能力取决于当前桥接版本。

### 模型健康与自动回退

```bash
botmosire --data-dir DIR harness model health
botmosire --data-dir DIR harness model policy '{"pinned":true}'
botmosire --data-dir DIR harness model policy '{"pinned":false,"retries":2,"retryMs":45000}'
botmosire --data-dir DIR harness model resume
```

Agent 在 Pi 和 DSH 都能使用 `bm_harness_model` 的 `health`、`policy` 或 `resume`。更新策略时把字段放在 `patch`。

Pi 的 `set` 和 `restore` 在忙碌时默认排队，指定 `immediate` 会被拒绝。Pi 默认只记录 Inbox 模型健康。使用 `harness model policy '{"enabled":true}'` 启用自动回退。重试次数和退避由 Pi 的 `settings.json` 管理。详见 [Pi 模型与恢复](docs/pi-host.md#4-控制模型与工具)。

DSH 默认启用自动回退。模型健康按实际路由、模型、档位和配置版本计数，报告最近 24 小时内每项配置最多 100 次请求尝试和 100 个回合。明确的无效凭据和签名不兼容在首错后中止。可重试错误默认额外尝试两次，并从首次失败起限时 45 秒。可恢复故障的默认冷却为 10 分钟。`enabled:false` 关闭自动恢复，`pinned:true` 保留失败预算和暂停行为并固定模型。

回退优先使用近期在原会话完成过回合的配置。`candidates` 可排序，元素为 `{provider,model,reasoningEffort?}`。可信 QQ `/debug` 展示回退原因。默认按 DSH profile 及凭据变化区分统计版本。不同提供者共享中转网关或凭据时，可在 `routes` 中按 provider 配置 `{route,revision,gateway,credential}`，各值为非密文标识。共享网关或凭据使用相同标识。更换密钥时递增 `revision`，并更新 `credential` 标识，密钥仍只配置在 DSH。

全部候选失效时，BM 继续收消息并暂停自动唤醒。修复或选好当前模型后，执行 `harness model resume`。需要回切首选模型时，可先通过 `health` 查到 `preferred`，再用 `set` 在新的回合启用。确认工具尚未执行的失败批次可以自动续接一次。曾执行工具或结果不明确的批次见 `status` 的 `inbox.modelReview`。用 `inbox panel --batch 批次ID` 查看原消息，按列出的操作 ID 用 `qq operation-status` 查发送回执。

## Agent 发起分阶段升级

使用 Python 3.12+ 和 systemd 用户服务。先在私有运行目录放置 `upgrade.json`，指定版本目录、运行时设置文件及服务名。服务启动器从运行时设置读取 `release` 指向的版本。该设置还保存绑定的 `session` 和 Node 可执行文件路径 `node`。

```json
{
  "releaseRoot": "/home/user/.local/share/botmosire/releases",
  "runtimeSettings": "/home/user/.config/botmosire/runtime.json",
  "service": "botmosire.service"
}
```

**跨 Inbox 协议升级**：从旧 JSON 桥接升级到聊天记录版时，不能先单独切换 `runtime`。先用当前版本 `upgrade prepare TAG SHA256` 校验发布包；成功后使用回执中 `path` 指向的已校验目录执行：

```bash
python3 "$PREPARED_PATH/scripts/upgrade.py" --data-dir DIR bundle TAG
botmosire --data-dir DIR upgrade status OPERATION_ID
```

`bundle` 在当前回合结束后同时选择新 BM 与新桥接，重启服务一次，核对原会话、工具、版本与已启用的 OneBot 来源；切换失败则恢复两项选择。重启期间来源短暂断连。已支持该命令的版本也可用 `upgrade bundle TAG` 或 `harness_upgrade` 的 `bundle` 操作。不要在发起升级的回合里等待回执，先结束回合让服务排空。

协议兼容的版本仍可分两阶段升级：

```bash
botmosire --data-dir DIR upgrade prepare v0.1.2 SHA256
botmosire --data-dir DIR upgrade runtime v0.1.2
botmosire --data-dir DIR upgrade status OPERATION_ID
botmosire --data-dir DIR upgrade bridge v0.1.2
```

`prepare` 下载对应 GitHub Release 并校验 SHA-256。已有发布包时可传 `--archive FILE`。`runtime` 和 `bridge` 各自立即返回操作 ID，随后由独立 systemd 用户单元执行。第一步等当前轮收尾，替换外部运行时并用旧桥接插件恢复原会话。第二步替换桥接插件并重启 DSH，外部运行时和 OneBot 来源保持在线。两步均等待同会话和 MCP 恢复。失败时恢复该步骤的旧选择，结果可查询。

Agent 可调用 `harness_upgrade` 执行同样的操作。用 v0.1.1 引导时，可在 DSH 终端运行新版发布包中的 `python3 scripts/upgrade.py --data-dir DIR ...`。首次切换前由升级执行器确认一段空闲时间。支持暂停交接的运行时会在升级期间停止启动新 Inbox 回合。

### DSH 宿主升级

Agent 使用 `bm_harness_upgrade`，stdio MCP 使用 `harness_upgrade`，CLI 使用以下命令。三个入口共用执行器和回执。需要上述 systemd 配置、Python 3.12+、pnpm 和可用的 npm 仓库。发布包需同时包含 `scripts/upgrade.py`、`scripts/host_upgrade.py` 和 `scripts/dsh-offline.cjs`。首次使用先按上节部署包含新能力的 BM 和桥接。

```bash
botmosire --data-dir DIR upgrade check
botmosire --data-dir DIR upgrade host-prepare 0.3.0-rc.2 26.13.1
botmosire --data-dir DIR upgrade status PREPARE_ID
botmosire --data-dir DIR upgrade host-switch PREPARE_ID
botmosire --data-dir DIR upgrade status SWITCH_ID
botmosire --data-dir DIR upgrade host-rollback
```

每行是独立操作。最后一行只在需要退回上一个宿主时执行。`check` 查询 BM、DSH、Node 及公开插件的版本，查询失败的版本为 null。Agent 自行评估版本，候选使用精确版本号。准备的工具参数例如 `{"action":"host-prepare","version":"0.3.0-rc.2","nodeVersion":"26.13.1"}`。可选 `plugins` 是已有依赖名到精确版本的映射，CLI 将映射作为第三个 JSON 参数。未指定时复制当前 profile。pnpm 安装关闭生命周期脚本。

**生产回执会唤醒真实 Agent。** 即使从 CLI 发起准备，预检结束后生产 Agent 也会收到结果，可能按原有策略发送 QQ 消息。需要静默演练时使用隔离实例和模拟来源。单独查询 check 或 status 不触发回执。

准备、切换和主动回滚立即返回操作 ID，终态事件写入 Inbox。准备成功后读 `PREPARED` 回执，将其中的 `candidate` 传给 `{"action":"host-switch","candidate":"..."}`。原会话恢复后用 `{"action":"status","operation":"..."}` 核对结果。升级器不定时追随最新版本。选择托管宿主期间切换基础 home 或 profile 前先退回原启动配置。

RC2 与旧版 dsh-mcp-connector 0.2.97 不兼容。含此插件时可在准备请求指定 `"plugins":{"dsh-mcp-connector":"0.2.130"}`。预检会检查 DSH 跳过的插件包，并通过离线模型调用管理工具，处理一条模拟消息。预检使用临时 HOME、独立数据目录、复制的会话与 profile、随机回环端口和模拟来源。自定义插件的绝对路径、外部服务及插件自有数据需单独核对。切换前等待会话落盘，停下 DSH 后备份绑定会话，BM 和 Inbox 继续运行。新代次必须恢复同一会话、预设、模型控制、来源和真实管理工具调用。失败回滚只还原本次绑定会话及宿主选择，不回退 Inbox 或撤销外部动作。主动退回旧版沿用最新会话。

`ROLLED_BACK` 表示候选失败且旧宿主已验收。`RECOVERY_FAILED` 表示恢复未通过，应检查操作回执、systemd 日志与 DSH_HOME 下的 `botmosire-snapshots`，保留现场。私有安装及预检日志位于 `DIR/upgrade/hosts/准备ID/`，可能含 Web 登录信息。保留仍被当前或上一次选择引用的目录。

开发时运行 `npm test`。提供两个 dsh 绝对路径可启用隔离的真实宿主测试，示例为 `BM_DSH_TEST_BINS=/old/bin/dsh:/new/bin/dsh npm test`。测试使用旧版会话和离线模型，不接入 QQ。

## Contributors

- [M.Hikari (@c1589190)](https://github.com/c1589190) · 项目维护者
