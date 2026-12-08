## Why

An Agent operating the production instance needs to install an available BotMosire release and replace its DSH bridge with a recoverable handoff.

## What Changes

- Verify a pinned release archive before installing it to a versioned directory.
- Let the Agent request separate runtime and bridge changes and query durable operation results.
- Quiesce Inbox delivery, let the current DSH turn finish, and resume the bound session after each change. Restore the previous selections if readiness fails.

## Capabilities

### New Capabilities

- `staged-self-upgrade`: Agent-initiated runtime and bridge upgrades with an independent executor.

### Modified Capabilities

None.

## Impact

Adds a local upgrade helper for a systemd user service and a shared CLI/MCP entry. Existing Inbox, DSH session, and OneBot settings remain the deployment inputs.
