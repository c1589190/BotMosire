## Why

BotMosire 需要一个可由常驻 Pi Agent 同时服务 Inbox 和 SSH 用户的宿主，且保持单会话写入者、可核对投递证据和可回退路径。Pi 原生 TUI 已提供交互界面，托管进程需要把 Inbox、控制面和现有工具接到同一个运行实例。

## What Changes

- 增加显式 Pi 宿主：`run --pi-session FILE` 通过实例私有 tmux 服务启动 Pi TUI 并加载 BotMosire 扩展；`pi attach` 连接同一实例。
- 绑定表记录宿主类型、稳定 ID 与规范路径（`pi:<id>`），保留 DSH/mock 键兼容并跨数据目录互斥。
- 私有 IPC 握手/心跳、意图/注入标记/终态证据、暂停与人工恢复，覆盖 P2 故障表。
- Pi 扩展复用 `bm_*` 原生工具、插件热加载、调试问答、QQ 出站台账、模型控制、按会话排队切换、Inbox 模型健康统计、可选故障回退与安全续接、记忆上下文映射。DSH 专用能力明确拒绝。

## Capabilities

### New Capabilities

- `pi-agent-host`：受管 Pi TUI 会话的绑定、投递、恢复、工具与控制面。

### Modified Capabilities

无已归档能力修改；既有 DSH 与 mock 入口保持原行为。

## Impact

新增 `src/pi.ts`、`src/pi-session.ts`、`src/pi-extension.ts`，修改 CLI、Supervisor、Inbox/worker 绑定、MCP 工具、控制命令、升级脚本和测试文档；Pi 支持自定义系统提示、独立工作区指令和通过 CLI 或 Agent 发起的分阶段升级。
