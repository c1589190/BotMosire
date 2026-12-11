# Proposal

## Why

118 上的主会话在 DeepSeek 的工具回合中切入 Gemini 后，因为历史工具调用缺少 Gemini 所需的签名而持续重试。期间中转站还返回过 401，OneBot 和 Inbox 一直在线，原会话只有手动切回 DeepSeek 后才继续处理积压。

## What Changes

- 记录绑定会话各模型配置的近期请求和回合成功率、失败类别及最近可用配置。区分鉴权、限流、上游故障、会话兼容性和工具业务错误。
- 默认在新回合应用可能改变工具历史兼容性的模型切换。仍允许所有者通过同一套 CLI 和 MCP 显式要求立即应用，并显示生效时点。
- 给同一请求的连续失败设上限。触发后默认从已授权且实测可用的配置中选取最近可用的一项，优先恢复原会话。候选均不可用时暂停自动投递，保留待办和诊断入口。
- 把失败批次及已发生的动作纳入恢复流程。明确标记恢复待处理的批次，保留原始消息与回执。

## Capabilities

### New Capabilities

- `model-health-and-failover` 负责模型健康证据、会话切换时点、自动回退和与 Inbox 的恢复约定。

### Modified Capabilities

当前长期规格目录尚无已归档条目。此提案细化 `self-managed-live-configuration` 中 `dsh-session-model-selection` 的切换时点，适用于可能改变工具历史兼容性的模型切换。其余已支持的模型选择与档位控制继续适用。

## Impact

涉及 DSH 桥接、BM 托管进程、Inbox 持久状态和所有者 CLI/MCP。可信 QQ `/debug` 与运行状态展示当前模型、故障类别和回退进度。沿用当前进程结构。
