# Pi 宿主适配说明与验收记录

基线与实现环境：BotMosire `0.1.12+`、Linux、Node.js 24+、tmux 3.4、Pi `1.10.0`。实现遵循 [Pi 适配开发计划](pi-agent-plan.md)，首轮交付 P0–P2 闭环和基础工具/控制面（P3 的大部分项）。计划与实现差异见下方“能力边界”。

## P0 真实行为核对

以下行为在本机 Pi `1.10.0`、真实 PTY/tmux 和本地模拟 provider 下记录，由 `test/pi-tui.test.mjs`、`test/pi-bridge.test.mjs`、`test/pi-recovery.test.mjs` 可重复验证。

| 检查项 | 观察结果 |
| --- | --- |
| 会话写盘 | Pi `1.10.0` 只在出现 user 或 assistant `message` 后创建/追加会话文件；仅有 `custom_message` 不足以让新文件落盘。BotMosire 因此拒绝缺失、损坏、无持久化 user/assistant 消息的会话文件，不静默新建；绑定已落盘会话后，`custom_message` 与 `custom` 终态条目都会立即追加到 JSONL。 |
| 注入顺序 | 空闲时 `pi.sendMessage(..., { triggerTurn: true, deliverAs: 'followUp' })` 依次产生 `before_agent_start(messageType: custom)`、`agent_start`、`turn_start`、`message_start/end(role: custom)`、后续 assistant/tool 消息；`custom_message` 条目含 `customType: botmosire-inbox`、`display: true`、`details.batchId/recovery`，模型上下文收到其中的 content，details 不入模。 |
| 输入竞争 | 注入前同步检查 `ctx.isIdle()`、`ctx.hasPendingMessages()` 与 UI 弹窗计数；忙时 Inbox 不冻结新事件，空闲后再取批次。测试中第一批忙碌期间第二批保持 `queued=1`，未并入第一批消息或 steering。 |
| 终态归属 | `agent_end` 可能早于重试/压缩结束；终态以 `agent_before_settle.outcome`/`turn_end.outcome` 判定，并在 `agent_settled` 时追加 `customType: botmosire-turn` 的 `custom` 条目（含 `batchId`、`recovery`、`outcome`、`aborted`、工具调用操作 ID）。`agent_settled` 自身只有 `aborted` 标记。已验证：成功、多轮工具、限流后重试成功（`completed`）、重试耗尽（`error`）、Escape/取消（`aborted`）、进程强杀（无终态条目 -> 待核查）。 |
| 远程交互 | 私有 tmux socket 服务承载 Pi TUI；`script`/PTY 附加后列出 client，detach 后 Pi PID、tmux server、会话 ID 与扩展代次都不变；`/reload` 替换扩展实例但同一 Pi PID，旧 socket 关闭且新扩展只订阅一次；`/new` 被 `session_before_switch` 取消并记录 `SESSION_SWITCH_BLOCKED`；`/quit` 导致宿主重启新代次。 |

## 运行时结构

新版桥接在 hello 声明 `presentation: 1`。BM 只发送已排版的 `content` 和投递元数据，扩展不再拼接 JSON 或恢复提示。普通 QQ 批次共享会话标题（如 `[QQ 111 群 333]`），`#1024` 是本地消息序号，`[图:2]` 是第 2 号消息段（从 0 开始）。`details.batchId/recovery` 仍是投递证据，旧会话无需迁移。遇到 `PI_INBOX_BRIDGE_UPDATE_REQUIRED` 时同步更新扩展和 BM，不要手动重投。

- `src/pi-session.ts`：解析 Pi 会话头/条目/树，校验持久化前提，按 `batchId` 与 `recovery` 查找注入条目及终态条目，映射到记忆上下文事件（行号作为稳定 seq，支持压缩条目、工具结果、脱敏与增量去重）。
- `src/pi.ts`：`PiRuntime` 管理私有数据目录、私有 tmux socket/服务、BotMosire IPC socket、`pi-owner.json`、Pi/扩展进程身份（PID + `/proc` starttime + 后代/归属校验）、心跳租约、意图/注入标记/终态证据、暂停/恢复、接管与有序回收；`PiOperations` 提供排队重启操作。
- `src/pi-extension.ts`：加载在 Pi 内，注册全部 `bm_*` 原生工具（复用 `executeTool`/`nativeTools`，支持插件工具热加载/卸载、取消信号、图片附件返回），连接私有 IPC，执行会话保护、批次注入、工具操作提取与终态证据写盘；按代次和批次聚合生成进展快照（生成开始、首次/末次非空增量、工具起止、可见重试、并行工具调用 ID 计数），仅上报时间、阶段、进展序号和工具名；支持模型查询/切换请求和带代次/批次/进展序号的条件取消。
- `src/supervisor.ts`：显式宿主选择（mock/DSH/Pi）；Pi 模式只启动 Inbox、来源和一个 Pi 宿主，不执行 DSH 升级检查；`dispatchPi()` 负责冻结、意图、注入协调、接受/终态核对、幂等完成与暂停；`inbox delivery`、`harness cancel`、`harness restart`、模型控制与状态/指标统一走现有 CLI/MCP 管理接口。
- `src/inbox.ts` / `src/worker.ts` / `src/child.ts`：绑定表记录 `host`、`native_id`、`session_path`；Pi 使用 `pi:<id>` 绑定键并保持既有 DSH/mock 键兼容；更换宿主、会话 ID 或会话文件会被拒绝；同一会话文件跨数据目录由 flock 锁互斥。

进程/资源计量：`processes.agent` 展示 Pi PID、tmux PID、宿主代次、扩展代次、握手报告与重启次数；指标 `roots.agent` 以私有 tmux server 为根，递归覆盖 Pi、工具子进程和 tmux 本身，避免漏算脱离 Supervisor 进程树的宿主。

## P2 故障恢复核对

状态文件位于数据目录：`pi-intents/`（投递意图）、`pi-injecting/`（扩展在调用 `sendMessage` 前持久化的注入标记）、`pi-evidence/`（终态证据）、`pi-cancel-requests/`（条件取消请求标记，按批次与恢复轮次保存）、`pi-pause.json`（投递暂停）。

| 故障位置 | 实现行为 | 覆盖测试 |
| --- | --- | --- |
| 冻结批次后、注入前 | 意图存在但无注入标记时证明未注入；重启后继续原批次，只注入一次。 | `test/pi-recovery.test.mjs` “Pi recovery preserves…” |
| 写意图后、注入结果未知 | 无会话条目但存在注入标记超过宽限期（或宿主代次变化）时暂停 `INJECTION_UNKNOWN`，不盲目重放。 | `test/pi-recovery.test.mjs` “Pi recovery pauses…” |
| 会话已写入、Inbox 未接受 | 从会话条目识别接受，补记 `accept()`；已有终态则直接完成，不重复注入。 | `test/pi-recovery.test.mjs` “Pi recovery preserves…” |
| 接受后进程死亡、工具可能已执行 | 终态缺失时暂停 `TERMINAL_UNKNOWN`；保留原批次与工具记录供人工核查，不推断成功、不自动重发。 | `test/pi-recovery.test.mjs` “Pi recovery pauses…” |
| 终态已记录、Inbox 未完成 | 先持久化 `pi-evidence/`，再幂等 `finish()`；重启后只补记完成，不重复注入。 | `test/pi-recovery.test.mjs` “Pi recovery preserves…” |
| 旧连接迟到 / 旧恢复轮次 / 人工回合 | IPC 只接受当前 socket 与宿主代次；证据按 `batchId + recovery` 精确匹配；人工回合没有 bot 批次消费记录时不产生对当前批次的终态。条件取消只接受匹配当前宿主/扩展代次、连接、批次、恢复轮次和进展序号的请求，工具/重试/压缩/人工/未知阶段拒绝。 | `test/pi-recovery.test.mjs` 单元测试 + 代次/恢复轮次验证 |
| 条件取消已受理但终态丢失 | 请求标记先持久化；等待匹配的 `botmosire-turn` 终态并幂等结算一次。超过 30 秒无终态证据时进入 `TERMINAL_UNKNOWN` 待恢复提示，保留原批次，不重复注入或取消。 | `test/pi-recovery.test.mjs` “Pi observe mode alerts…” / “Pi cancel recovery checks…” |

`botmosire --data-dir DIR inbox delivery status` 显示暂停批次、原因与代次。核查外部操作后，从当前 `pause` 复制全部三个字段执行 `inbox delivery resume '{"batchId":"...","generation":"...","recovery":0}'`。缺少或不匹配的字段会被拒绝。尚未握手时，`generation` 使用持久化的校验令牌。该命令会关闭此批次，标记为 `reviewed`，不会重发。若 Inbox 提交后进程退出，重启会核对最近完成的批次并清除残留暂停。`inbox_delivery` MCP 工具使用同一入口。

## 响应性诊断与停滞恢复

`status`、`bm_harness_status` 和可信 QQ `/debug` 的 `responsiveness` 汇总队列与回合进展：即时就绪数量与最老就绪等待、低优先级积压、当前批次类型（`qq`/`debug`/`system`）与切换时的入批等待、当前阶段/进展序号/静默时间/并行工具数、工具耗时和最近批次摘要。指标 `batches` 最多保留 200 条摘要，包含排队、回合耗时、最大生成静默间隔、工具耗时、结算结果和可关联时的首发耗时，不包含消息正文、工具参数或凭据。心跳只说明连接存活，不会刷新生成进展。

阶段含义：`starting`/`generating` 为模型生成或等待增量，`tool` 为工具执行（并行调用按 ID 集合计数），`retrying` 为可见重试/退避，`compacting` 为压缩，`human` 为人工回合或待处理人工输入，`settled` 为已终态。桥接版本缺少进展能力、连接失联、数据陈旧、当前没有活动批次或批次不匹配时，状态显示进展未知及原因，不使用丢失的数据自动取消。可信 QQ `/debug` 的摘要只展示时间、阶段、序号和工具名等元数据，不展示私聊正文或工具内容。

`inbox` 默认启用停滞条件取消。

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `stallMode` | `cancel` | `cancel` 请求条件取消。`observe` 只告警。 |
| `stallWaitSeconds` | `60` | 有即时消息就绪时，最老就绪等待达到该秒数触发告警/取消资格。 |
| `stallSilenceSeconds` | `180` | 受管 Pi 批次在可生成阶段连续无进展达到该秒数，且等待阈值已满足时具备取消资格。 |

启用 `cancel` 后，Supervisor 在发送前复核配置、待投递即时队列、连接、活动批次、代次和进展序号，按批次持久化请求后再发送条件取消；扩展在调用 `abort()` 前再次核对当前状态。旧桥接仅观察，不会降级为无条件 `cancel()`。持续输出的慢回合只告警；工具执行、重试退避、压缩、人工输入和无法判明的阶段均排除。取消请求可能被扩展因代次/批次变化、生成已推进、工具运行中或人工输入而拒绝，此时当前工作继续，同一批次不再重复请求。

取消受理只代表请求已收到：继续等待匹配的 `botmosire-turn` 终态，按实际结果幂等结算一次并释放队列调度下一批，不重放原批次或已发送的 QQ 操作。若取消后 30 秒仍无终态证据，`status` 和 `inbox delivery status` 显示待恢复批次与提示并暂停投递，原批次保留且不并行注入或重复取消。先核查该批次在 Pi 会话 JSONL 的注入/终态条目、`pi-evidence/` 和 `qq operation-status` 记录，再用暂停中的 `batchId`、`generation` 和 `recovery` 执行恢复；恢复命令把批次标记为 `reviewed`，不会重发。要停止新的自动取消请求，随时切回观察模式：

```bash
botmosire --data-dir DIR config get inbox
botmosire --data-dir DIR config update inbox '{"stallMode":"observe"}'
botmosire --data-dir DIR config reset inbox
botmosire --data-dir DIR inbox delivery status
botmosire --data-dir DIR inbox delivery resume '{"batchId":"...","generation":"...","recovery":0}'
```

## 能力对照

| 能力 | Pi 宿主 | 说明 |
| --- | --- | --- |
| 显式宿主选择 | 支持 | `run --pi-session FILE`；与 `--dsh-session`/`--manual-agent` 混用启动前报错；Pi 缺失、版本超出 1.10.x 和 1.11.x、会话损坏/缺失/工作目录不匹配时直接报错，不退回 mock。 |
| 单写入者与接管 | 支持 | 会话文件旁分别由 Supervisor 和 Pi 持有启动锁与写锁。Supervisor 被强杀后，存活的 Pi 继续持有写锁，其他数据目录无法启动第二个写入者。原目录验证 `pi-owner.json`、tmux server PID/starttime/cmdline、扩展握手与心跳后接管同一 Pi；否则先有序回收旧实例再启动。 |
| 私有 tmux 与连接 | 支持 | 私有 `pi-tmux.sock`、`-f /dev/null`、参数 shell 单引号转义；`botmosire pi attach` 只连接实例自己的服务，不触碰个人 tmux。 |
| 会话保护 | 支持 | `session_before_switch/fork/tree` 默认取消并提示恢复办法；`session_tree`/绑定变化报告违规；`/reload` 正常替换扩展；`/quit` 被视为宿主退出并重启，主动停止使用 Supervisor 信号。 |
| Inbox 投递与恢复 | 支持 | 批量冻结、高低优先级、低优先级摘要、过期调试请求沿用既有 Inbox 规则；Pi 证据独立实现；暂停/恢复校验预期批次与代次；默认启用条件取消。 |
| 原生工具 | 支持 | `bm_*` 名称/参数校验/执行复用 `src/mcp.ts`，插件工具热加载/卸载，错误结果与取消信号，图片工具附图片内容；实际请求工具列表已在模拟 provider 捕获验证。 |
| 调试与 QQ | 支持 | `debug ask/reply`、`bm_debug_reply`、`bm_qq_send/reply/*`、引用/图片/超时与 Inbox 出站台账（操作 ID 幂等）复用；TUI 普通输出不会自动发 QQ。 |
| 控制面 | 部分 | `harness cancel`、`harness_lifecycle restart`（返回操作 ID，待当前工具结果落盘后重启）、`harness operation`、`harness model get/list/set/restore`、`inbox_delivery` 支持。`bm_config` 的 inbox/onebot/debug 范围可用。 |
| DSH 专用能力边界 | 明确拒绝 | `harness_preset`/`dsh-preset-list`、`config` 的 `dsh` 范围在 Pi 下明确报告能力限制，不误执行。 |
| 模型控制与恢复 | 支持 | Pi 原生注册表和重试，忙碌时排队切换。BM 统计 Inbox 回合健康，支持按策略切换及一次安全续接。 |
| 上下文与记忆 | 支持 | Pi 会话条目按行号稳定映射到 `memory_context` 上下文副本；支持 user/assistant/tool/custom_message/compaction，重启与增量扫描去重，敏感信息脱敏。 |
| 指标 | 支持 | `metrics` 包含 supervisor/inbox/source/agent 分组及最多 200 个批次摘要；agent 以 tmux server 为根统计 Pi+工具子进程+tmux 服务；状态展示忙闲、暂停原因、绑定、代次、重启次数和响应性诊断。 |
| 发布/升级/回退 | 支持 | CLI 与 `bm_harness_upgrade` 共用分阶段发布、维护窗口、候选预检、回执与失败回退。Pi 宿主支持 1.10.x 和 1.11.x。 |

## 能力边界与未完成项

- 本机未用真实 QQ 账号做 Pi 全链路验收；QQ 仅通过模拟 OneBot 验证工具出站幂等。真实账号验收沿用 [OneBot 验收文档](onebot-live-acceptance.md) 的授权范围。
- 未做 DSH Web 与 Pi TUI 的同机同模型 24 小时资源长跑对比；现有指标窗口约 10 分钟，PSS 需按 [开发计划](../docs/development-plan.md) 另行采集。先前模拟/空载数据不代表 TUI 收益。
- `test/pi-tui.test.mjs` 已通过真实 PTY 验证 `/new`、`/clone` 及 `/resume`、`/fork`、`/tree` 的交互选择，检查命令被阻止后 Pi PID 和会话 ID 保持不变。
- 真实自动压缩轮次未纳入 PTY 自动化；Pi 自身负责自动压缩，`compaction`/`context_edit` 条目映射由会话解析单测覆盖。人工 `/compact` 在无交互确认的当前 TUI 下未产生压缩条目，留待交互式验证。
- 未提供键盘输入或屏幕文本用于投递/成功判定；所有投递与证据来自会话 JSONL、持久意图/注入标记/终态证据与 IPC 握手。

## 测试与运行记录

干净检查命令（本机 Node 26.13.1、Pi 1.10.0、tmux 3.4）：

```bash
npm ci
npm run build
BM_DSH_TEST_BINS="$(command -v dsh)" npm test
```

本机当前运行 `npm test` 共 60 项测试：59 项通过，1 项现有 DSH Web 离线用例因未设置 `BM_DSH_TEST_BINS` 跳过。设置 `BM_DSH_TEST_BINS="$(command -v dsh)"` 后运行该用例；其余回归无跳过。

### 消息检索基准

`test/reading-benchmark.test.mjs` 用五万条合成消息对照旧参数查询和组合查询（`sender` + `segmentTypes` + `[since, until)`），同时从第二个连接持续执行组合查询并测量并发入队延迟，记录完整与精简结果字节数。本机当前一次运行记录（测试会重新测量并输出到诊断）：

| 指标 | 结果 |
| --- | ---: |
| 旧参数查询中位数 | 0.15 ms |
| 组合查询中位数 | 0.29 ms |
| 并发入队 P95 / 最大 | 10.58 ms / 21.88 ms |
| 完整结果 / 精简结果字节 | 29,833 B / 12,653 B（42.4%） |

旧参数返回结构与内容保持兼容；精简模式返回相同的序号和游标，省略原始消息段。当前数据量下查询与并发入队没有明显堵塞，暂未新增检索专用索引。

### 会话读取开销

首次加载分块读取 JSONL。后续检查文件身份、时间、长度和最多 512 字节的文件开头，追加时核对旧末尾并只解析新增的完整行。上下文和投递证据共享索引。解析后的历史保留分支与投递所需信息，已处理的普通消息正文可释放。

下表只测 Supervisor。真实 Pi TUI 连接本机模拟模型，在种子会话追加 0、1024 或 4096 条各带 8192 字节数据的 `custom` 条目，每组启动就绪后等待 1.8 秒，再空闲采样 3.5 秒。CPU 按单核计算，逻辑读取量取自 `/proc/<pid>/io` 的 `rchar`，内存取自 `smaps_rollup`。

| 会话大小 | CPU | 逻辑读取 MB/s | RSS MiB | PSS MiB |
| --- | ---: | ---: | ---: | ---: |
| 6.6 KiB | 3.43% | 0.076 | 76.6 | 33.1 |
| 8.13 MiB | 3.43% | 0.076 | 82.7 | 40.0 |
| 32.50 MiB | 2.86% | 0.077 | 103.8 | 58.3 |

修复前同样的 8.13 MiB 会话测得 18.57% CPU、119.43 MB/s 逻辑读取和 170.06 MiB RSS。短时采样只用于检查会话扫描开销。Pi 进程本身的内存仍随历史增长，整机长期收益待测。

新增测试：

- `test/pi-runtime.test.mjs`：CLI 参数与诊断；绑定；单实例/跨数据目录互斥；原生工具请求；投递；强杀 Supervisor 后接管；Pi 崩溃重启；正常停机释放锁。
- `test/pi-bridge.test.mjs`：忙闲调度；调试问答；取消；插件工具热加载/卸载；模拟 OneBot 出站幂等；模型控制与 DSH 能力限制；工具内自请重启及操作回执；进展快照、仅心跳、并行工具、重连、旧代次过滤、忙碌时可信 QQ `/debug`。
- `test/pi-recovery.test.mjs`：会话证据/恢复轮次/分支单测；上下文映射与脱敏单测；P2 故障表各行的恢复/暂停/人工恢复；限流重试成功与耗尽；观察模式告警、先发送再取消、取消与完成竞争、重启核对终态和待恢复提示。
- `test/responsiveness.test.mjs`：固定时钟下 Inbox 就绪/批次耗时分类；配置字段；200 条批次摘要上限；虚拟时钟 735 秒持续输出/完全静默/观察模式告警；条件取消校验和未知阶段简报。
- `test/reading-interface.test.mjs`：组合筛选、时间边界、缺失发送时间、分页去重、Unicode 精简预览和详情回查。`test/reading-benchmark.test.mjs`：五万条合成消息的旧/组合查询、并发入队 P95 与完整/精简字节对比。
- `test/pi-tui.test.mjs`：真实 Pi/私有 tmux/模拟 provider；`pi attach` 与 detach、`/new` 保护、`/reload`、`/quit` 重启。
- 缺少受支持的 `pi`（1.10.x 或 1.11.x）或 `tmux` 时，真实 Pi 测试以明确原因跳过；其余单元/CLI 测试仍运行。现有 DSH 与 mock 回归保持通过。

## 操作手册

### 1. 准备专用 Pi 配置与会话

```bash
export BM_PI_AGENT="$PWD/.botmosire/pi-agent"
export BM_PI_CWD="$PWD/.botmosire/pi-workspace"
mkdir -p "$BM_PI_AGENT" "$BM_PI_CWD" "$PWD/.botmosire/pi-sessions"
chmod 700 "$BM_PI_AGENT" "$BM_PI_CWD" "$PWD/.botmosire/pi-sessions"
```

`<agent-dir>/models.json` 配置模型与凭据，`<agent-dir>/auth.json` 可用 Pi 原生登录保存 API key/OAuth，`settings.json` 设置默认模型/重试/压缩。示例 `models.json`：

```json
{
  "providers": {
    "deepseek": {
      "name": "DeepSeek",
      "baseUrl": "https://api.deepseek.com/v1",
      "apiKey": "$DEEPSEEK_API_KEY",
      "api": "openai-completions",
      "models": [
        { "id": "deepseek-flash", "name": "DeepSeek Flash", "reasoning": false,
          "input": ["text"], "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
          "contextWindow": 128000, "maxTokens": 8192 }
      ]
    }
  }
}
```

先创建一次带持久化对话的专用会话（也可以交互启动后完成一轮对话）：

```bash
cd "$BM_PI_CWD"
pi --agent-dir "$BM_PI_AGENT" --session-dir "$PWD/../pi-sessions" \
   --session-id botmosire-main -p '初始化 BotMosire 专用会话' --offline
```

记录生成的 `*.jsonl` 会话文件路径。BotMosire 会读取会话头稳定 ID/工作目录，要求文件已存在且包含 user/assistant 消息；空文件、仅头文件、损坏文件或工作目录不一致都会拒绝启动。推荐使用独立工作目录与独立配置目录，不依赖 SSH 登录 shell 的环境。

### 2. 启动与连接

```bash
botmosire --data-dir .botmosire/pi-runtime run \
  --pi-session "$PWD/.botmosire/pi-sessions/<file>.jsonl" \
  --pi-agent-dir "$BM_PI_AGENT" --pi-cwd "$BM_PI_CWD" \
  --onebot-config .botmosire/onebot.json
```

可选 `--pi-bin /path/to/pi`、`--pi-extension /path/to/dist/pi-extension.js`。查看状态：

```bash
botmosire --data-dir .botmosire/pi-runtime status
botmosire --data-dir .botmosire/pi-runtime pi attach
```

`pi attach` 通过实例私有 tmux socket 连接到实际处理消息的 Pi TUI；SSH 断开只会 detach，不影响投递。当前管理期内 `/new`、`/resume`、`/fork`、`/clone`、`/tree` 被取消并显示提示；`/reload` 重新加载扩展；`/quit` 等同于宿主退出，Supervisor 会重启。要正常停止请向 Supervisor 发 SIGTERM 或停止其 systemd 单元。

### 3. 投递、暂停与恢复

```bash
botmosire --data-dir DIR inbox delivery status
botmosire --data-dir DIR inbox delivery resume '{"batchId":"...","generation":"...","recovery":0}'
botmosire --data-dir DIR debug ask '汇报当前状态'
```

后台自动投递失败/不确定时会在 `pi-pause.json` 记录暂停并由 `status` 展示。进展未知时（旧桥接、失联、数据陈旧或无匹配批次）先看 `status.responsiveness.agent.reason`，确认是否缺少进展事件；这不影响队列数据查询。条件取消已受理但 30 秒无终态证据也会进入待恢复提示，状态会给出批次 ID、恢复提示和 `pendingRecovery`。先按提示核查原批次会话条目、`pi-evidence/` 与 `qq operation-status` 记录，再用正确批次/代次恢复。过期或不匹配的恢复命令会被拒绝。不要手工删除会话文件；需要重新绑定绑定会话时，请新建数据目录并使用新的专用会话文件。默认启用条件取消，可随时切回观察模式。

```bash
botmosire --data-dir DIR config update inbox '{"stallMode":"cancel","stallWaitSeconds":60,"stallSilenceSeconds":180}'
botmosire --data-dir DIR config update inbox '{"stallMode":"observe"}'
```

### 4. 控制、模型与工具

- 工具：Pi 模型会看到 `bm_*` 原生工具，与 DSH/MCP 共用参数校验与注册表；插件工具通过 `plugins load/reload/unload` 热更新。
- 取消：`botmosire harness cancel` 或 MCP `harness_cancel`。
- 重启：`harness_lifecycle` / `botmosire harness restart REQUEST_ID` 返回操作 ID，待当前工具结果落盘与批次结束后重启宿主；`harness operation ID` 或 `harness_operation_status` 查询。
- `botmosire harness model get|list|set|restore` 使用 Pi 原生注册表。忙碌时 `set` 和 `restore` 默认将选择按会话保存到 `pi-model-pending.json`，空闲后在下一次 Inbox 注入前应用。`get` 返回 `next`、`lastUsed` 和 `pending`。`apply: "immediate"` 要求空闲。排队模型失效时检查 `status` 的 `lastError`。
- `botmosire harness model health` 查看最近 24 小时已结算的 Inbox 回合和扩展可见的请求结果。`observationAvailable` 反映桥接能力。Agent 可用 `bm_harness_model` 的 `health`、`policy` 和 `resume`。Pi 自身先重试，次数和退避在 `settings.json` 中配置，Pi 的策略接口不接受 `retries` 和 `retryMs`。
- 自动回退默认关闭。先让备用模型成功完成 Inbox 回合，再执行 `botmosire harness model policy '{"enabled":true}'`。BM 按 `candidates` 顺序优先选择近期成功且未冷却的配置。默认同一 provider 共享网关和凭据，限流或服务故障可能同时排除该 provider 的所有模型。`routes` 可指定实际共享范围和版本别名，不要填写凭据。
- 内容拒绝不会触发切换。可恢复故障没有可用候选或设置 `pinned:true` 时，投递暂停，收消息继续。修复故障或用 `set` 选好模型后执行 `botmosire harness model resume`。仅终态证明没有执行工具的普通失败批次可续接一次。工具执行、调试批次和再次失败的续接进入 `inbox.modelReview`，不会自动重发。终态缺失仍按投递暂停流程处理。
- DSH preset 和 `config` 的 `dsh` 范围只适用于 DSH。

### 5. 提示词

每轮启动时读取绑定工作区的 `systemprompt.md`，默认替换 Pi 的系统提示前缀。`AGENTS.md` 走 Pi 的工作区指令区段，与系统前缀独立。存在 `AGENTS.override.md` 时优先使用它。`status` 的 `processes.agent.prompt` 报告上一次装配的时间、文件路径与 SHA-256，不输出正文。

可在运行目录 `pi-prompt.json` 设置 `promptFile`（显式路径优先，相对路径基于工作区，支持 `~/`）、`workspacePrompt`（默认 true）、`complete`（设为 false 时作为附加区段保留 Pi 默认提示）。未指定路径且工作区文件缺失、为空或链接到工作区外时，回退到 `$DSH_HOME/bma3/systemprompt.md`，默认 `~/.dsh/bma3/systemprompt.md`。无可用人设时沿用宿主提示。已读取的回退文件暂时不可用时，本进程沿用其最近一次有效值。

### 6. 升级与回退

**跨 Inbox 展示协议时使用成套升级**。从 `0.1.14-dev.20261222.3` 等旧 JSON 桥接升级至 `0.1.15-dev.20261227.1`，先 `upgrade prepare TAG SHA256`，再执行 `python3 "$PREPARED_PATH/scripts/upgrade.py" --data-dir DIR bundle TAG`（`PREPARED_PATH` 为已校验回执中的 `path`）。由独立单元等待当前轮结束，重启整套 BM 与桥接，保留 Pi 版本和原会话；失败时恢复两项选择。不要用下方分阶段的 `runtime`、`bridge` 命令跨协议切换。

从 `0.1.14-dev.20261222.3` 起，Pi 主动重启会先短暂等待旧进程退出，新进程最多等待 2 秒获取会话写锁。若启动失败时仍有进程持锁，升级回执会提示 `session writer lock is still held`。请检查原会话的写入进程，保留锁文件，避免并发写入。

**2026-12-22 兼容性记录**　旧版 BotMosire `0.1.14-dev.20261222.1` 单独重启 Pi 可载入 1.11.0，重启 Supervisor 却会因版本限制失败。先部署本补丁，再执行下方宿主升级命令。`/reload` 只重载扩展。`host-switch` 会等待当前批次完成，保留 Supervisor 和会话并重启 Pi。

在 Linux 用户 systemd、pnpm、tmux 和 npm 仓库可用的环境下，将 Pi 1.10.0 放在 PATH 首位，运行 `node scripts/test-pi-upgrade.mjs 1.11.0 26.13.1`。该测试使用独立服务、临时会话和模拟模型，验证在途排空、切换、服务重启、回退和逐条投递。

沿用 README 的 systemd 用户服务配置。在私有运行目录的 `upgrade.json` 中增加 `"host":"pi"`，提供 `service`、`runtimeSettings` 和 `releaseRoot`。启动器每次从 `runtimeSettings` 指定的 JSON 中读取绝对路径 `release`、`node`，执行该版本的 `dist/cli.js`。`session` 填 Pi 原生 ID，不带 `pi:` 前缀。保留会话文件、工作区、agentDir、运行目录及 QQ 配置。发布包需含 `dist/pi-extension.js` 及 `scripts/upgrade.py`、`scripts/host_upgrade.py`、`scripts/pi_upgrade.py`。

```bash
botmosire --data-dir DIR upgrade check
botmosire --data-dir DIR upgrade prepare TAG SHA256 --archive FILE
botmosire --data-dir DIR upgrade runtime TAG
botmosire --data-dir DIR upgrade status OPERATION_ID
botmosire --data-dir DIR upgrade bridge TAG
botmosire --data-dir DIR upgrade host-prepare 1.11.0 26.13.1
botmosire --data-dir DIR upgrade host-switch PREPARE_ID
botmosire --data-dir DIR upgrade host-rollback
```

Agent 通过 `bm_harness_upgrade` 传入同名 `action`。按回执逐步执行，`check` 仅查询。`prepare` 校验版本和摘要，省略 `--archive` 从 GitHub Release 取包。`runtime` 排空后重启服务并固定旧桥接。成功后 `bridge` 仅重启 Pi 并核对新桥接、原会话与来源 PID。失败自动恢复本阶段之前的选择，所以桥接回退后仍使用新 BM 运行时。

`host-prepare` 通过 pnpm 安装指定 Pi 和 Node，并在独立目录中启动无 QQ 的预检实例。可用 `plugins` 指定已安装且以绝对目录注册的 Pi 包版本。收到 `PREPARED` 后使用其 `candidate` 进行 `host-switch`。`host-rollback` 恢复上次宿主选择。`ROLLED_BACK` 表示本次切换失败且旧选择已恢复，`RECOVERY_FAILED` 需要核查回执、服务日志和实际会话。
