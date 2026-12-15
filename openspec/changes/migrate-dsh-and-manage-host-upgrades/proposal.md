## Why
118 上的 Agent 可以更新 BM 与桥接，却不能切换承载自己的 DSH、Node 和插件。DSH 0.3.0-rc.2 的 Node 要求和工具接口都有变化，需要在旧宿主仍可恢复时验证新组合。

## What Changes
- 支持 0.2.2-rc.5 到 0.3.0-rc.2 的迁移，保留原会话、预设、历史和记忆。
- 扩展 CLI 与 Agent 共用的升级入口，使 Agent 可查版本、准备、预检、提交切换、取回结果和回滚。
- 独立执行器在 Agent 退出后验证新宿主及工具，失败时恢复旧选择与数据。

## Capabilities
### New Capabilities
- `managed-host-upgrades`：版本化宿主和 Agent 自主升级。
### Modified Capabilities
无已归档能力修改。

## Impact
影响 DSH 启动和桥接、升级执行器、部署目录、工具接口与运维测试。保留原 BM 分阶段更新协议和现有 QQ 接入。
