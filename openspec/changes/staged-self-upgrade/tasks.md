## 1. Implementation

- [x] 1.1 Expose the pause barrier and independent DSH bridge selection.
- [x] 1.2 Stage checksum-verified release assets and run each phase under independent supervision.
- [x] 1.3 Expose phase initiation and status to both the CLI and the bound Agent.

## 2. Acceptance

- [x] 2.1 Verify the two phases and recovery locally with DSH.
- [ ] 2.2 Let the remote Agent request the verified phases and check the original session and OneBot.

Local acceptance used DSH Web 0.2.2-rc.5, a deterministic model and a local OneBot WebSocket fixture. The bound Agent requested both phases, restored the original session and MCP, and kept the runtime and source PIDs through the bridge phase. The executor rejected an incorrect digest and rolled back a candidate that exited on start.
