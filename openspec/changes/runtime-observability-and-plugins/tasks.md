## Implementation and verification

- [x] 1. Implement bounded runtime metrics and expose them through CLI and MCP.
- [x] 2. Implement the Node plugin lifecycle, shared Inbox and OneBot context and dynamic Agent tools.
- [x] 3. Ship and test the optional Inbox HTTP plugin.
- [x] 4. Add trusted private QQ debug, hot configuration and self-avatar updates.
- [x] 5. Verify DSH stale-bridge recovery and whole-service restart under systemd.
- [x] 6. Document local use, pass automated and local integration tests, verify the staged upgrade, and build the v0.1.8 release assets.

## Local verification

- All 22 tests passed from a clean source archive. The local OneBot fixture covered private debug with DSH offline, immediate removal from the trusted list, outbound avatar image bytes, and operation receipts.
- A local HTTP client exercised publisher authentication, repeat submissions and distinct publisher identities. Pending Inbox notifications survived plug-in unload and reached the restored DSH session once.
- DSH Web 0.2.2-rc.5 used an isolated profile and synthetic model. The packaged runtime upgraded from v0.1.7 through the real systemd executor in two phases. The existing session resumed, the source stayed up through the bridge phase, and DSH added, called and removed a plugin tool without restarting.
- A separate transient systemd unit recovered the original session and pending batch after BM and DSH were both killed. The old source and Inbox processes exited, and the new metrics recorded the supervisor restart. The automated stale-bridge test also verified the maintenance guard and recovery from a stopped process.
