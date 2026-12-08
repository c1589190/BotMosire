## Why

The production Bot needs to hear QQ voice messages, locate all direct mentions in an Inbox backlog, and handle a batch without repeated tool calls. Low-priority traffic needs a longer default interval between automatic turns.

## What Changes

- Fetch QQ voice from its message and segment, normalize it for the configured DeepSeek speech-to-text service, and provide explicit CLI and MCP transcription.
- Add scoped, paginated Inbox views with compact mention entries. Support selection within a revision and bulk confirmation using the displayed sequence boundary.
- Deliver new low-priority QQ group traffic as a compact digest, with a default interval of 7,200 seconds between low-priority turns.

## Capabilities

### New Capabilities

- `qq-voice-transcription`: Read and transcribe stored QQ voice by its message locator.
- `inbox-batch-workflow`: Filter, review and confirm Inbox work in batches.
- `inbox-low-digest`: Persistent low-priority digest timing and compact delivery.

### Modified Capabilities

None.

## Impact

The release changes the Inbox schema additively. It adds OneBot voice actions, an optional ASR API credential, and matching CLI and MCP controls. Host upgrades retain the separate self-upgrade plan.
