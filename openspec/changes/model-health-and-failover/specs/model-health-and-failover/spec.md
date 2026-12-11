# Model Health and Failover

## Purpose

让 BotMosire 在模型配置失效或会话续跑不兼容时，凭借近期实测结果恢复已绑定的原会话，并让所有者核对回退原因、模型选择以及每条待办的处理结果。

## ADDED Requirements

### Requirement: Record health by effective model configuration

BM SHALL 记录实际使用的提供者、路由、模型和思考档位，以及必要的非明文配置版本。每个配置 SHALL 给出有界窗口内的样本量、请求成功率、可归因的回合结果及最近成功时间。

#### Scenario: A single step retries

- **WHEN** 同一个模型步骤连续失败后终于成功
- **THEN** 状态 SHALL 分别显示尝试次数和步骤的最终结果，同一步骤只计一个终态
- **AND** 用户取消、业务工具错误和 QQ 发送错误 SHALL 独立计数

#### Scenario: Route changes under the same model name

- **WHEN** 中转入口或凭据版本改变，模型名称保持相同
- **THEN** 新配置 SHALL 使用自己的健康记录
- **AND** 缺失证据 SHALL 显示为未知，诊断 SHALL 仅保存脱敏的错误类别、状态码和关联标识

### Requirement: Activate incompatible model changes at a turn boundary

BM SHALL 默认在下一轮开始前应用兼容性未证实的模型切换，并报告当前、待生效和最近实际使用的配置。所有者 CLI 和 Agent SHALL 可以显式请求立即应用。

#### Scenario: Switching providers from a tool call

- **WHEN** Agent 用模型工具申请从 DeepSeek 切到 Gemini，回合仍有工具结果等待续答
- **THEN** DeepSeek SHALL 完成当前回合，待切换配置 SHALL 在原会话下一轮开始前应用
- **AND** 切换回执 SHALL 标明目标模型和生效时点

#### Scenario: Pending selection survives an interruption

- **WHEN** BM 或 DSH 在已登记切换、目标请求尚未发出时重启
- **THEN** BM SHALL 恢复待生效选择，并用原会话的持久边界判定何时应用

### Requirement: Bound model failure and select a proven fallback

BM SHALL 默认限制连续失败的模型请求。达到阈值时，BM SHALL 按所有者策略选用仍被授权、满足任务能力且近期实测成功的配置。首选配置、实际配置和回退原因 SHALL 可查询。

#### Scenario: Permanent authentication failure

- **WHEN** 当前路由返回明确的无效凭据错误，且存在独立、相容的已知可用配置
- **THEN** BM SHALL 结束当前失败请求，并在安全边界启用该配置
- **AND** 共用失效凭据的候选 SHALL 被跳过

#### Scenario: Incompatible conversation history

- **WHEN** Gemini 对当前会话返回明确的工具签名缺失错误
- **THEN** BM SHALL 限制这一请求的重试并记录会话兼容性故障
- **AND** 该故障 SHALL 作用于当前会话与配置的组合，独立探测结果 SHALL 保留其各自的范围

#### Scenario: Transient failure and cooldown

- **WHEN** 超时、限流或上游错误耗尽短重试预算
- **THEN** BM SHALL 对相关路由启动冷却并选取符合条件的回退项
- **AND** 单次纯文本探测成功 SHALL 仅更新探测结果，首选模型的重新启用 SHALL 由所有者操作

#### Scenario: Payload failure or long healthy turn

- **WHEN** 模型返回现有内容拒绝类别，或回合仍有正常模型输出、步骤推进或工具进展
- **THEN** BM SHALL 沿用对应内容处理或继续运行
- **AND** BM SHALL NOT 仅因回合持续时间长就判定当前路由故障

### Requirement: Recover Inbox work with effect boundaries

恢复 SHALL 保留原 Inbox 批次和会话证据。BM SHALL 仅在确认无外部副作用时自动续接批次，并为已执行或结果不确定的动作保留核对入口。

#### Scenario: Failure before any tool execution

- **WHEN** 失败批次已被原会话接受，且持久记录能证实本轮没有工具执行和已提交的部分输出
- **THEN** BM SHALL 在验证后的安全边界引用原批次续接一次
- **AND** BM 或 DSH 重启 SHALL 保持同一批次和恢复身份，原事件 SHALL 保留一份

#### Scenario: Previous action may have taken effect

- **WHEN** 失败前 DSH 已执行工具或动作结果无法证明
- **THEN** BM SHALL 将批次标记为待核对并提供原消息、步骤及已有回执的定位信息
- **AND** BM SHALL NOT 自动重放该轮工具动作

#### Scenario: No eligible configuration remains

- **WHEN** 当前请求失败且所有已验证候选都处于故障、冷却或能力不匹配状态
- **THEN** BM SHALL 暂停新的自动唤醒，并继续接收与保存 OneBot 和其他来源事件
- **AND** 所有者 SHALL 能从 CLI、MCP 或可信 QQ 状态查看原因，通过有权限的控制入口恢复投递
