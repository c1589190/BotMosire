## Why

Operators need to diagnose BotMosire from QQ when the model or DSH cannot answer. Local extensions and remote websites also need an entry point into the existing Inbox.

## What Changes

- Add bounded local performance samples and a trusted private QQ `/debug` command with hot configuration.
- Provide a Node plugin lifecycle and APIs for the Inbox, OneBot and dynamic Agent tools. Ship the Inbox HTTP adapter as an optional plugin.
- Recover a persistently unresponsive DSH bridge through the existing supervisor. Verify whole-service recovery under systemd.
- Expose self-avatar updates through the existing OneBot operation ledger.

## Capabilities

### New Capabilities

- `runtime-observability`: Local sampling, QQ status and managed recovery.
- `node-source-plugins`: Hot activation, disposal and the Inbox HTTP adapter.
- `qq-self-avatar`: Account avatar changes from an instance-local image.

## Impact

The CLI and Agent share the new status, configuration and plugin operations. The existing Inbox remains the owner of ingestion and delivery. Existing releases can upgrade the runtime and DSH bridge in two phases.
