## 1. Reading and pending work

- [x] 1.1 Add account-scoped message history with quote lookup and confirmed sends.
- [x] 1.2 Add versioned Inbox panel inspection and acknowledgement.
- [x] 1.3 Add QQ image and forward reading with optional long image slices.

## 2. Acceptance

- [x] 2.1 Exercise the public commands and regressions. Document supported providers and deployment dependencies.

Local tests covered conversation isolation, older SQLite receipts, snapshot acknowledgement, and FFmpeg slicing. The loopback integration ran on 118 with a fixture OneBot server. It exercised the authenticated WebSocket, CLI and stdio MCP, including forwarded images and the two forward action parameter forms. [Command reference](../../../README.md#查看待办与会话历史)
