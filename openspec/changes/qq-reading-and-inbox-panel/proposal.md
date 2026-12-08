## Why

Media, the Inbox panel, and conversation history were the top three gaps reported by the production Bot after the bma3 migration.

## What Changes

- Let the agent retrieve QQ images, view slices of long images, and expand merged forwards using their saved message locators.
- Give the agent a structured Inbox panel with versioned acknowledgement of the entries it viewed.
- Add paginated local QQ history and lookup of the exact message referenced by a reply.

## Capabilities

### New Capabilities

- `qq-reading`: Conversation history, quote lookup, and media reading.
- `inbox-panel`: View and acknowledge pending entries without changing host turn tracking.

### Modified Capabilities

None.

## Impact

The Inbox database gains additive indexes and acknowledgement state. CLI and MCP share the same commands. The OneBot source resolves provider media and stores it in the private runtime directory.
