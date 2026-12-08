## 1. Debug question and reply

- [x] 1.1 Persist requests and replies in Inbox and deliver eligible questions to the DSH bridge.
- [x] 1.2 Expose local CLI ask, get, and list plus the Agent MCP reply tool.

## 2. Verification

- [x] 2.1 Exercise question, reply, expiry and recovery through the CLI and MCP. Document the workflow.

The automated suite covers idempotent ask and reply, expiry before delivery, DSH recovery, and offline lookup. On 118, an isolated DSH Web `0.2.2-rc.5` session with a deterministic model answered both blocking and asynchronous CLI requests through the native MCP connection. After shutdown, its answer remained readable from the CLI. See [operator commands](../../../README.md#向-bot-提问调试).
