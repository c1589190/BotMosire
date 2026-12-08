## Why

Use the same DSH Web session for manual interaction and automatic Inbox delivery.

## What Changes

- Launch an isolated DSH Web profile with a BotMosire host plugin.
- Restore the selected session and report event-backed delivery progress.
- Expose status and cancellation through a local MCP server.

## Capabilities

### New Capabilities

- `dsh-web-session`: Supervised binding and delivery to a DSH Web session.

### Modified Capabilities

## Impact

Adds a DSH launcher, plugin, durable dispatch intent, and stdio tools.
