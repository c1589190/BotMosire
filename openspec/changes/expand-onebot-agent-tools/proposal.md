# OneBot 能力与 Agent 工具

## Why

118 的生产 Agent 已能收消息和回文本，配图等操作仍需临时绕到 OneBot。把当前部署能执行的 QQ 能力统一提供给 Agent，可以沿用消息板、账号路由和结果查询，也能让 Agent 在调用前判断能力是否可用。

## What Changes

- 以 OneBot 11 标准和 118 实际运行的 LLOneBot 8.3.2 为基线。盘点已注册的动作及消息段，按业务功能映射到 Agent 工具，维护实机支持证据和账号级能力结果。
- 首先实现图文、原生引用、表情与点名、主动发送、撤回和已投递点名回查。随后覆盖目录和历史、媒体和文件、好友与群操作、扩展及服务运维。
- 将普通 QQ 操作、凭据和部署运维分别接到相应模块。Agent 与所有者使用相同的授权和执行路径。凭据由相应连接或账户操作持有，工具响应只提供所需的业务结果。
- 保留已有工具和消息历史。新增能力通过宿主无关的 MCP 和 CLI 提供，接入同一套校验、路由及结果记录。

## Capabilities

### New Capabilities

- `onebot-capability-discovery` — 按账号列出可执行的业务能力和提供者证据。
- `qq-outbound-actions` — 组合并发送 QQ 消息、处理撤回和出站回执。
- `qq-read-and-media-tools` — 查找联系人、消息、点名与附件，补查平台历史。
- `qq-account-and-group-actions` — 执行好友、群组、文件、相册和账号操作。

### Modified Capabilities

## Impact

影响 OneBot 来源、Inbox 和消息板、出站操作记录、QQ 媒体处理、Supervisor、CLI 与 MCP。118 当前使用正向 WebSocket，QQ 与 BotMosire 分机部署。DSH 桥接复用同一 MCP 工具面。验证分为本地协议测试、118 只读验证和受控目标实机验证。
