# Design

## Context
Pi 1.10.0 的 TUI 由单个进程持有 JSONL 会话；`custom_message` 仅在会话已有持久化 user/assistant 消息后稳定追加，终态需在 `agent_settled` 由扩展持久化为自定义条目。现有 Inbox、批次规则、工具分发和 QQ 出站台账可复用，宿主差异集中在进程生命周期、投递注入、会话证据和控制能力。

## Goals / Non-Goals
支持常驻 Pi TUI、SSH 附加/断开、单写入者、跨重启核对与人工恢复，保留 mock/DSH 回归。Pi 每轮通过结构化提示选项装配系统前缀与工作区指令。升级使用共享的独立 systemd 操作单元，先切运行时并固定旧桥接，再重启 Pi 切换扩展。Pi 宿主候选先在独立会话预检，失败按阶段恢复。首轮不实现 DSH preset、键盘/屏幕文本判定投递，也不做 24 小时资源对比。

## Decisions
1. 专用 tmux socket 与 `-f /dev/null` 启动私有 Pi 服务；启动参数单引号转义，环境清除父 Pi 会话标记；Supervisor 通过所有权文件、`/proc` starttime、tmux server cmdline 和扩展握手验证实例，先接管，失败再有序回收，不触碰个人 tmux。
2. 绑定键为 `pi:<session-id>`，绑定表增加 host/native_id/session_path；同一会话文件旁 flock 跨数据目录互斥。启动前及主动重启前校验 Pi 版本（1.10.x 或 1.11.x），启动前校验会话头、持久化消息与工作目录，不静默新建或回退 mock。
3. 投递前先持久化意图；扩展在调用 `sendMessage` 前写注入标记，空闲且无排队/弹窗时以 `customType: botmosire-inbox`、`details.batchId/recovery` 注入；终态在 `agent_settled` 追加 `customType: botmosire-turn` 条目并写 `pi-evidence/`。Supervisor 以会话条目与证据核对接受/终态，先证据后幂等完成 Inbox；不确定时暂停并要求带预期批次/代次的恢复。
4. 扩展复用 `executeTool`/原生工具定义，插件目录变更通过重新注册隐藏旧定义与活动工具集合维护；模型控制经 IPC 调用 Pi 模型注册表，忙碌时默认按会话持久化选择，空闲后、下一次 Inbox 注入前应用。显式立即切换要求空闲。DSH 专用操作在 Supervisor、MCP 和升级脚本三处显式拒绝。
5. 指标以 tmux server 为 agent 组根进程，递归统计 Pi、工具子进程与 tmux；状态展示绑定、忙闲、暂停原因、代次与重启次数。Pi 会话条目按 JSONL 行号映射到记忆上下文副本。

6. Pi 负责原生重试。扩展在终态保存可见请求的模型、时间、错误分类和工具证据。Supervisor 按批次、恢复轮次和请求序号去重，使用公共 ModelHealth 统计和选择候选。Pi 默认关闭自动回退。启用后只有具备安全证据的普通批次可用原 Inbox 身份续接一次。工具副作用、调试批次或续接再次发生可恢复故障时转人工复核。无可用候选时暂停并允许显式恢复。

## Risks / Trade-offs
强杀发生在注入标记与终态之间时无法证明副作用是否完成，选择暂停待人工核查而非自动重放。Pi 文本以 custom_message 入模，与人工输入共享会话历史，归属只依据结构化 details/条目，不匹配用户正文。真实自动压缩、长时资源与真实 QQ 验收需独立运行记录。

## 开发与测试流程
先用真实 Pi+模拟 provider 核对会话写盘、注入、终态、PTY/tmux 交互与恢复，再实现 host/绑定/投递/工具控制，复用既有 DSH/mock 测试回归。详细行为记录与操作手册见 docs/pi-host.md。
