# BotMosire Pi Agent 适配开发计划

基线为 BotMosire `1b6ab7b`、Linux、Pi `1.10.0`。本文供实现和代码审核使用。下文的命令接口和新增文件名均为建议，勾选项需附测试或运行证据。正式变更按仓库约定在 `openspec/changes/` 下记录设计、规格差异和任务。

## 交付目标

让一个常驻 Pi Agent 同时服务 Inbox 和 SSH 用户。用户通过原生 Pi TUI 查看正在运行的对话、手动输入、取消和调用工具。SSH 断开后继续收发消息。无需 Web 界面。首轮保留 DSH 和 mock 入口，用独立数据目录验证 Pi，保留回退路径。

**建议先验证由 BM 托管独立 tmux 服务中的 Pi TUI，使用 Pi 扩展桥接 Inbox。** 这样用户连接的就是实际处理消息的进程。tmux 是待验证的部署选择。若改用 SDK，先演示原生 TUI 如何接入同一运行实例、看到流式输出并控制当前回合。另起 `pi --resume` 写同一 JSONL 会产生两个写入者。禁止通过模拟键盘输入或解析屏幕文本投递、判定成功。

```text
SSH --> bm pi attach --> private tmux --> Pi TUI + BM extension
                                             ^    |
                                             |    v
OneBot <--> Source <--> Supervisor <------ local IPC
                            |
                          Inbox
```

图中 `bm` 代表 `botmosire`。Supervisor 负责进程生命周期、代次、命令和投递协调，Inbox 保管消息、批次与出站记录。扩展负责确认会话、注入、原生工具和回合证据。终端连接只影响交互。首轮不做空闲休眠、平台迁移或直接改写 DSH 历史。

## P0　先跑通真实 Pi 行为

在独立临时 HOME、工作目录和 Pi 配置下，用本地模拟模型和真实 PTY 测试。记录 Pi 包版本、启动参数、事件顺序及脱敏后的会话条目。以下路径相对 `@earendil-works/pi-coding-agent/`，核对实际安装版本的 `docs/extensions.md`、`docs/sessions.md`、`docs/session-format.md` 和对应实现。使用公开 API，内部函数只用于核对行为。

- [x] **会话写盘**。（见 [Pi 宿主适配说明](pi-host.md#p0-真实行为核对)；`test/pi-runtime.test.mjs`、`test/pi-tui.test.mjs`）读 `dist/core/session-manager.js` 的 `_hasConversation()`、`_persist()`、`appendMessage()`。1.10.0 新会话仅有 `custom_message` 时可能尚无文件。分别测空会话首次注入、已有历史、首个 assistant 响应前强杀。建议首版先绑定已落盘的专用会话，提供创建和验证步骤。文件缺失时拒绝静默新建。
- [x] **注入与输入竞争**。（`test/pi-bridge.test.mjs`、`test/pi-tui.test.mjs`）读 `dist/core/agent-session.js` 的 `sendMessage` 相关分支及 `dist/core/extensions/types.d.ts` 的 `before_agent_start`。验证空闲时 `pi.sendMessage(..., { triggerTurn: true })` 的 `customType`、`details`、可见内容、入模内容和落盘顺序。模拟检查空闲后用户抢先提交、已有排队输入、UI 阻塞及流式输出。确认不会意外转成 steering 或并入人工回合。无法可靠关联时先暂停该批次。
- [x] **终态**。（`test/pi-recovery.test.mjs` 覆盖成功/工具/重试成功/耗尽/取消/强杀；压缩条目映射见单测）记录 `agent_end`、`agent_before_settle`、`agent_settled` 及消息结束事件。前者可能早于重试或压缩结束。`agent_before_settle.outcome` 提供候选结果，`agent_settled` 只有 `aborted` 标记。用成功、工具多轮、限流重试成功、重试耗尽、自动压缩、Escape 和人工排队验证归属与最终结果。
- [x] **远程交互**。（`test/pi-tui.test.mjs`：私有 tmux、attach/detach、`/reload`、`/new` 保护、`/quit`；真实自动压缩交互留待补测）无 SSH 客户端时启动并完成一次工具调用。连接后观察流式输出、输入中文、调整窗口、断开、再次连接，核对 Pi PID 和会话 ID。验证 `/reload` 后扩展只订阅一次。记录 tmux、Pi 和扩展的空闲占用。

P0 的交付物为可重复运行的探针和事件记录。优先解决单写入者、首条证据和回合归属，再实现自动恢复。

## P1　宿主选择、启动与回收

建议接口为 `botmosire --data-dir DIR run --pi-session FILE` 和 `botmosire --data-dir DIR pi attach`。配置明确 Pi 可执行文件、工作目录、专用配置目录及扩展路径。说明如何配置模型和认证，避免依赖 SSH 登录 shell 的环境。

| 检查点 | 实现与审核要求 |
| --- | --- |
| `src/cli.ts` 的 `run` 参数与 `supervise()` 调用 | 显式区分 mock、DSH、Pi。混用参数在启动前报错。Pi 缺失、版本不兼容、会话损坏时给出诊断，不退回 mock。保留现有 OneBot 参数。 |
| `src/supervisor.ts` 的构造函数、`run()`、worker 创建循环、`supervise()` | 提取最小宿主接口，涵盖启动、就绪、状态、投递、取消、排空、停止和进程身份。检查所有 `this.dsh`、`this.dshOptions` 及其否定分支。Pi 模式只起一个 Agent，不执行 DSH 升级检查。 |
| `src/child.ts`、`src/worker.ts`、`src/inbox.ts` 构造函数和 `binding` 表 | 从会话头读取稳定 ID，记录宿主类型、规范路径和 ID。可用 `pi:<id>` 作为新绑定键。既有 DSH 键保持兼容。更换文件、ID 或宿主不得绕过原绑定。验证同一会话跨数据目录互斥。 |
| `src/dsh.ts` 的 `DshRuntime`，建议新增 `src/pi.ts` | 使用实例私有 tmux socket 和独立服务，隔离个人 tmux。启动参数安全传递，避免路径被 shell 二次解释。以实际 Pi 进程、会话和扩展握手确认就绪。tmux 客户端退出不代表 Pi 退出。 |
| `src/local.ts`、`src/control.ts`，建议新增 `src/pi-extension.ts` | 本机私有 IPC，检查目录和 socket 权限。握手包含协议版本、实例、代次、会话、PID、工具就绪和能力。拒绝旧代次回执，心跳超时暂停新投递。日志和状态不暴露密钥。 |
| `src/runtime-metrics.ts`、`src/supervisor.ts` 的 `roots.agent`、`restarts.agent`、`processes.agent` | tmux 服务可能脱离 Supervisor 进程树。计入真实 Pi、工具子进程和专用 tmux 服务，避免重复统计。状态展示忙闲、暂停原因、绑定、代次和重启次数。 |

- [x] 对 Supervisor 被强杀后仍存活的 Pi，先验证实例所有权和心跳，再接管或有序回收。旧实例未隔离前不启动第二个写入者。测试 PID 重用、遗留 socket、Pi 崩溃、tmux 服务退出、启动失败退避和正常停机。不得清理个人 tmux 服务。
- [x] 处理 `session_before_switch`、`session_before_fork`、`session_before_tree` 以及实际会话变化。验证 `/new`、`/resume`、`/fork`、`/tree`、`/quit`。默认保护绑定，发现路径、会话或分支意外变化时暂停并显示恢复办法。区分断开终端与主动停止宿主。

## P2　投递、终态与崩溃恢复

从 `src/supervisor.ts` 的 `dispatchDsh()`、`acceptBatch()`、`finishRecordedBatch()` 和 `src/dsh-plugin.ts` 的 `claim()`、`findEvidence()`、`tick()` 梳理现有流程。复用批次规则，Pi 证据单独实现。对照 `src/inbox.ts` 的 `offer()`、`activeBatch()`、`accept()`、`finish()`、`skipExpiredDebug()` 和 `src/inbox-schedule.ts`。

1. 仅在宿主就绪、允许投递且能独占本次输入时注入。忙时保持入站落盘，空闲后重新调度。保留高低优先级、低优先级摘要与过期调试请求规则。
2. 以绑定、`batch.id` 和 `batch.recovery ?? 0` 标识一次逻辑投递。代次用于鉴别当前连接，重启后仍能查到前代的同一投递。先持久化投递意图，再注入带结构化标记的消息。不能从用户正文匹配标记。
3. 根据 P0 验证过的会话条目和回合证据确认 `accept()`。记录 entry ID、分支和关联信息。IPC 写成功、进入队列、扩展函数返回均不足以证明已经接收。先保存终态证据再通知 Inbox `finish()`，容忍重复和乱序回执。
4. 保留暂停、查证、恢复和人工处理入口。核对 `src/dsh-inbox-recovery.ts` 的 `recoverInboxRequest()` 与 `src/model-recovery.ts`。不确定时展示批次、原因和可执行操作。用户恢复前重新检查预期批次和代次，防止过期命令操作下一批。

| 故障注入位置 | 重启后预期 |
| --- | --- |
| 冻结批次后、注入前 | 取回原批次。可证明未注入时继续投递。 |
| 写意图后、注入结果未知 | 查询原会话和持久化证据。无法证明时暂停，避免盲目重放。 |
| 会话已写入、Inbox 未接受 | 补记接受，检查是否已有终态，不重复注入。 |
| 接受后进程死亡、工具可能已执行 | 对账工具和出站记录。缺少明确终态时进入待核查，不能推断成功或自动重发。 |
| 终态已记录、Inbox 未完成或回执丢失 | 幂等补记完成。重启后下一批可继续。 |
| 旧连接迟到、人工回合结束、同批次旧恢复轮次返回 | 均不得推进当前批次。 |

## P3　工具和现有功能逐项接通

- [x] **原生工具**。（`test/pi-bridge.test.mjs`、`test/pi-runtime.test.mjs`）核对 `src/mcp.ts` 的 `nativeToolName()`、`nativeTools()`、`executeTool()` 和 `src/dsh-plugin.ts` 的 `registerBridgeTools()`。Pi 扩展用 `pi.registerTool` 复用现有名称、参数校验与执行路径。验证 JSON Schema 转换、错误结果、取消信号、图片返回、插件热加载和卸载。检查 `bm_config` 前缀及工具重名。用真实模型请求或模拟 provider 捕获最终工具列表。
- [x] **控制面**。（`test/pi-bridge.test.mjs`；DSH 专用项返回能力限制）逐项检查 `src/cli.ts`、`src/control.ts`、`src/mcp.ts`、`src/supervisor.ts` 的 `dsh-cancel`、`dsh-operation`、`dsh-model`、`dsh-preset-list`、`runtime-config` 和 `inbox_delivery` 相关路径。分别测试用户 CLI 和 Agent 工具。重启先返回操作凭据，待当前工具结果落盘后执行，防止自重启死锁。DSH 专用 preset、配置在 Pi 下明确报告能力限制，直接调用也不能误执行。
- [x] **调试与 QQ**。（`test/pi-bridge.test.mjs` 覆盖调试答复、取消与模拟 OneBot 幂等）移除 `src/supervisor.ts` 中 `debug ask` 对 DSH 的硬绑定，核对 `src/debug.ts`、`src/qq-debug.ts`、`src/qq-outbound.ts` 与 `src/inbox.ts` 的 `beginSend()`、`finishSend()`、`lookupSend()`。验证 `bm_debug_reply`、`bm_qq_send`、引用、图片和超时。TUI 普通输出不会自动发往 QQ。模拟 OneBot 确认同一操作不会因恢复再次发送。
- [x] **模型控制**。（Pi 原生模型 get/list/set/restore 与忙碌/凭据限制；DSH 健康回退在 Pi 下明确不可用）对照 `src/dsh-model.ts`、`src/dsh-model-observer.ts`、`src/model-recovery.ts` 及 `recoverDshModel()`。明确 Pi 自带重试与 BM 切换模型的先后关系。验证 TUI 换模后的状态同步、凭据缺失、限流、失败切换、恢复轮次和工具副作用。无法安全切换时暂停并给出原因。
- [x] **上下文与记忆**。（`test/pi-recovery.test.mjs` 单测覆盖条目映射/压缩/工具结果/脱敏/增量去重；人设与 billion-context 资源差异留待真实配置对比）跟踪 `syncMemoryContext()`、`src/dsh-context.ts` 的 `captureDshContext()` 和 `src/memory-context.ts`。定义 Pi 条目到记忆事件的稳定映射，验证压缩、重启、分支、工具结果及增量去重。单独验证所需人设、系统提示与 billion-context 扩展，记录启用前后的资源差异。
- [x] **发布和回退**。（README 与 [Pi 宿主适配说明](pi-host.md#操作手册)，Pi 使用 `scripts/pi_upgrade.py` 实现宿主预检和切换）检查 `package.json`、`tsconfig.json`、`scripts/upgrade.py` 和 `scripts/host_upgrade.py`。从实际安装产物加载扩展，验证在仓库外启动。README 补齐安装、会话准备、启动、连接、断开、恢复、升级边界和回退指令。切换真实来源前先排空并核查未知发送，避免两个实例同时消费同一账号。

## P4　测试与审核交接

| 建议新增测试 | 对照与通过条件 |
| --- | --- |
| `test/pi-runtime.test.mjs` | 参考 `test/supervised-loop.test.mjs`、`test/host-upgrade.test.mjs`。从 CLI 验证参数、绑定、单实例、接管、重启和清理。 |
| `test/pi-bridge.test.mjs` | 参考 `test/dsh-bridge.test.mjs`、`test/debug.test.mjs`、`test/onebot.test.mjs`。验证工具可见且可调用、人工输入竞争、暂停后恢复、调试问答和模拟出站。 |
| `test/pi-recovery.test.mjs` | 参考 `test/dsh-inbox-recovery.test.mjs`、`test/model-recovery.test.mjs`。逐行覆盖 P2 表格，直接核对 Inbox、Pi 记录和出站次数。 |
| `test/pi-tui.test.mjs` | 真实 Pi、私有 tmux、模拟 provider。覆盖首次落盘、连接与断开、重试、压缩、重载、取消和强杀。缺依赖时明确列出跳过原因，审核报告单列真实运行结果。 |

- [x] 在干净安装下运行 `npm ci` 和 `npm test`。附版本、命令、通过和跳过数量。保留 mock 与 DSH 回归。真实账号验收沿用 [OneBot 验收文档](onebot-live-acceptance.md) 的授权范围。（2026-12-19：Node 26.13.1、Pi 1.10.0、tmux 3.4，`npm ci` 后 `npm test` 44 项：43 通过、1 跳过、0 失败；见 [Pi 宿主说明](pi-host.md#测试与运行记录)）
- [ ] 在同机、同模型、同工具与相近历史长度下分别跑 DSH Web 和最终 Pi TUI 方案。记录空闲、连续消息、长会话、工具峰值和 24 小时趋势。分别报告 Agent 组与 BM 全组 RSS、PSS、CPU、排队 p95、失败和重复发送次数。`botmosire metrics` 只保留约十分钟的滚动窗口，长跑需定期留存，Linux PSS 另采 `/proc/<pid>/smaps_rollup`。先前空载 RPC 数据不能代表 TUI 部署收益。
- [ ] 提交审核时附基线与实现提交、配置示例、能力对照表、失败恢复记录、资源数据、未验证项和回退演练。按 P0、P1、P2、P3 分开提交便于定位。首轮可先交可运行的 P0–P2 与基础工具闭环，列清尚未接通的功能。

**审核优先级**　先看是否只有一个会话写入者，再看错误回合是否能推进 Inbox、强杀后是否会重复发 QQ、SSH 断开是否影响运行。上述问题解决后，再根据实际资源数据和功能覆盖决定是否切换远程默认宿主。
