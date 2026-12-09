# Proposal

## Why

主 Agent 需要自行调整 BotMosire 的运行策略和当前会话的模型，以便随消息量和任务复杂度调整行为。

## What Changes

- MCP 和 CLI 共用配置读取、修改和恢复入口。Inbox 和 OneBot 策略在线应用，连接和启动参数由相应组件接手。
- DSH bridge 提供绑定会话的模型目录、当前选择和切换入口。模型和思考等级作为一次会话操作写入。
- 用原生 DSH 和从 v0.1.4 开始的分阶段安装验证 v0.1.5。

## Capabilities

### New Capabilities

- `managed-runtime-configuration` 管理实例在线配置和组件交接。
- `dsh-session-model-selection` 发现和调整绑定会话的模型与思考等级。

### Modified Capabilities

## Impact

影响托管进程、Inbox、OneBot worker、DSH bridge 和所有者 CLI。沿用现有发布包和两阶段升级格式。
