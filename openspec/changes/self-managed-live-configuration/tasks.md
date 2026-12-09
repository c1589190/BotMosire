# Tasks

## 1. Runtime configuration

- [x] 1.1 Add shared CLI/MCP scope commands and persist Inbox policy changes with revision checking.
- [x] 1.2 Apply OneBot policy changes in place and stage changed connections before committing.
- [x] 1.3 Apply DSH launch options through managed restart and recovery.

## 2. Session model

- [x] 2.1 Expose native DSH model catalog, current selection, last request, apply and restore through the bridge and owner control plane.

## 3. Acceptance

- [x] 3.1 Document command usage and verify policy reloads, connection recovery and the DSH model switch locally.
- [x] 3.2 Validate the v0.1.4-to-v0.1.5 staged installation and bridge reload locally before release.

本地使用 DSH 0.2.2-rc.5、隔离的 systemd 用户服务和测试 OneBot 连接完成两阶段升级。保留旧 bridge 时验证 Inbox 在线配置，替换 bridge 后验证同一轮模型续答、档位校验、端口切换后的会话恢复和恢复上一选择。自动测试覆盖 OneBot 原地策略、登录校验失败后的恢复和配置持久化。
