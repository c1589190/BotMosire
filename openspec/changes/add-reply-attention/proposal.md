## Why

机器人刚在群里回复后，普通追问可能进入两小时摘要，打断对话。

## What Changes

- 对话对象和其他群友分别获得 180 秒和 90 秒的跟进窗口。自动注入消息标注原因和静默建议。
- 保留原有点名、引用、私聊和摘要策略。

## Capabilities

### New Capabilities

- `reply-attention`：按会话计算回复后的消息加分。

### Modified Capabilities

无。

## Impact

涉及 Inbox 入库判定、SQLite 索引、OneBot 测试和 README。活跃群可能增加 Agent 回合数。
