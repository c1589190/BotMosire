## 1. Implementation

- [x] 1.1 Resolve QQ voice and expose on-demand transcription through CLI and MCP.
- [x] 1.2 Add paginated mention evidence and scoped batch confirmation.
- [x] 1.3 Persist and schedule two-hour low-priority digests.

## 2. Acceptance

- [x] 2.1 Verify protocol, panel revisions, batching, restart and timing behavior. Document the new options.

The test suite exercises voice retrieval through a fixture OneBot and the stdio MCP, WAV normalization and a mock ASR response. Inbox tests cover a 420-message mention backlog, revision and exact selection, filtering through a visible boundary, and the two-hour digest clock across supervisor state recovery. [Usage](../../../README.md#查看待办与会话历史)
