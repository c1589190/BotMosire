## Why

Operators need the bma3 workflow of asking the running Bot directly and retrieving its answer without opening DSH Web or sending a chat message.

## What Changes

- Add CLI commands to ask the bound DSH session, wait for an answer, or retrieve a saved result.
- Deliver each question through Inbox and accept its answer through a dedicated MCP tool.
- Persist each request, deadline and first answer across process restarts.

## Capabilities

### New Capabilities

- `debug-qa`: Operator questions and replies from the bound DSH session.

### Modified Capabilities

None.

## Impact

Affects local control, Inbox SQLite, DSH bridge, and stdio MCP. Remote operators can use the existing SSH access to run the CLI.
