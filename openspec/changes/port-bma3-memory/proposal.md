## Why

BotMosire retains QQ records and can resume DSH, while bma3 also gave the Agent a persistent notebook and a bounded copy of DSH events. Restore those capabilities with the existing Node runtime and retain the bma3 reading interface and SQLite data.

## What Changes

- Restore the five bma3 `memory_*` tools and use the same JSON interface from the operator CLI.
- Read bma3 `memory.db` tables in their original format and provide an explicit snapshot import for a BM instance without a notebook database.
- Use the existing DSH bridge to capture a bounded context copy. Leave note selection to the Agent.

## Capabilities

### New Capabilities

- `agent-memory`: Persistent Agent-authored notes, compatible retrieval and feedback, DSH context browsing, and optional import of bma3 data.

## Impact

The existing Inbox worker owns the memory database and operator/Agent calls share validation. The DSH bridge supplies session events. Existing Inbox databases, deployment configuration and package dependencies require no changes.
