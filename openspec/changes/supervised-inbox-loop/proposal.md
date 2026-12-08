## Why

BotMosire needs a testable process and persistence boundary before integrating DSH and QQ.

## What Changes

- Add one startup entry point that supervises Inbox, a simulated source, and a simulated Agent.
- Persist incoming messages and delivery state, with idempotent event ingestion and batch acceptance.
- Expose local status and controls for exercising the simulated loop and Agent recovery.

## Capabilities

### New Capabilities

- `supervised-runtime`: Single-instance startup, child supervision, and local control.
- `inbox-delivery`: Durable intake, batch delivery, and recovery.

### Modified Capabilities

## Impact

Adds the Linux Node.js runtime, SQLite storage, CLI, and an integration test.
