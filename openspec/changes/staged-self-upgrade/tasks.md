## 1. Implementation

- [x] 1.1 Expose the pause barrier and independent DSH bridge selection.
- [x] 1.2 Stage checksum-verified release assets and run each phase under independent supervision.
- [x] 1.3 Expose phase initiation and status to both the CLI and the bound Agent.

## 2. Acceptance

- [x] 2.1 Verify the two phases and recovery locally with DSH.
- [x] 2.2 Let the remote Agent request the verified phases and check the original session and OneBot.

Local acceptance used DSH Web 0.2.2-rc.5, a deterministic model and a local OneBot WebSocket fixture. The bound Agent requested both phases, restored the original session and MCP, and kept the runtime and source PIDs through the bridge phase. The executor rejected an incorrect digest and rolled back a candidate that exited on start.

The maintenance regression test confirms that an existing DSH turn can finish while a new event stays queued. Dispatch resumes when the maintenance marker is cleared.

Production acceptance on host 118 upgraded both components from v0.1.1 to v0.1.2. The bound Agent prepared the official asset and requested runtime operation `3b41b6f9-b9c0-44cf-8fcf-214d396e8db2` through the bootstrap helper. It then requested bridge operation `0f26ca96-24a9-45c2-ab30-ef3b61b938b4` through MCP. Both succeeded with the same DSH session. After the bridge change, the plugin reported v0.1.2, MCP was connected, and the runtime and real OneBot source kept their PIDs. The restored Agent read both operation results through MCP and replied with `BM-SELF-UPGRADE-OK`.
