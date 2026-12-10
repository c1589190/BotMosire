## Why

On a live OneBot connection, BotMosire discarded the upstream explanation for failed sends and made the Agent work around nested forwards, group file references, and long screenshots. DSH sessions need one short set of names for the BotMosire tool catalog.

## What Changes

- Persist upstream write replies and transport failure details with the existing QQ operation receipts.
- Return usable attachment references for nested forwards, download group files from known identifiers, and produce long-image slices in one call.
- Publish `bm_*` native tool names in DSH using the same catalog and command handling as standalone MCP.

## Capabilities

### New Capabilities

- `qq-outbound-diagnostics`: Explain individual outbound attempts with durable upstream evidence.
- `qq-attachment-reading`: Open forwarded attachments, group files, and long screenshots with composable references.
- `dsh-native-bm-tools`: Expose one compact tool catalog in current and resumed DSH sessions.

## Impact

OneBot source, SQLite receipts, media tools, CLI, MCP and DSH bridge. The current DSH session, owner CLI and external MCP clients retain their normal entry points. The remote Agent updates its own workspace instructions after rollout.
