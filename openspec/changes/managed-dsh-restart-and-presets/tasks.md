# Tasks

## 1. Managed DSH lifecycle

- [x] 1.1 Add the shared CLI/MCP restart and operation status, draining and session recovery. Test persistence, source continuity, and duplicate invocation.
- [x] 1.2 Verify a real DSH Agent can request its own restart and read its outcome in the same session.

## 2. DSH-native preset selection

- [x] 2.1 Expose native preset inventory, switch and reset. Verify a missing or unhealthy preset cannot replace the prior selection.
- [x] 2.2 Verify the real Creator tool composition, custom preset selection, reset, and failed activation recovery. Describe the workflow in README.

## Local acceptance

DSH Web `0.2.2-rc.5` ran from an isolated profile with a deterministic model and a simulated OneBot WebSocket source. The Agent called the lifecycle tool, received its operation ID, resumed the same native session and queried the successful result. The Web login entry recovered. The supervisor PID, source PID and OneBot connection were preserved.

The same Agent selected native Creator, used its Plugin Manager to list bundles, installed a local configuration bundle and applied its newly registered preset to the original session. Reset restored the original Standard preset. The automated bridge test additionally verified that a simulated activation mismatch rolls back to the previous effective preset and that a repeat request ID returns the persisted result.
