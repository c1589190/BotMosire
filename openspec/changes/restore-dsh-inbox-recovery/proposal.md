## Why

bma3 can recover a bound DSH session when DeepSeek rejects a newly injected Inbox preview with `Content Exists Risk`. BotMosire needs the same bounded recovery and a way to inspect and resume delivery while keeping the original messages and delivery evidence.

## What Changes

- Recover the first matching provider refusal by replacing only the owned preview with a batch reference and asking DSH for one native retry.
- Persist a delivery pause after a second matching refusal. Keep collecting and exposing Inbox entries and provide status and resume through CLI and MCP.
- Record the proposed BM extension interface and its Xvfb and OneBot pilots as exploratory work in the development plan.

## Capabilities

### New Capabilities

- `dsh-inbox-request-recovery`: Repair a narrowly identified Inbox request and expose the resulting delivery pause.

## Impact

The DSH bridge, supervisor dispatch and local owner CLI/MCP gain recovery controls. The current Inbox SQLite schema, native DSH session and OneBot connection can be reused.
