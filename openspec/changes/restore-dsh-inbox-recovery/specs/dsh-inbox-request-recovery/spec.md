## ADDED Requirements

### Requirement: Bounded Inbox preview recovery

BotMosire SHALL recover a matching DeepSeek refusal only for a newly injected, attributable Inbox preview in the bound session's first step.

#### Scenario: First matching refusal

- **WHEN** `deepseek-official` returns HTTP 400 with code `INVALID_REQUEST` and message `Content Exists Risk` for the current owned preview
- **THEN** the bridge SHALL replace exactly that model-visible node with a batch reference, preserve the original Inbox and journal, and request a single native retry after confirming the durable change

#### Scenario: Unrelated or unsupported failure

- **WHEN** the failure has a different signature, the request was aborted, the message belongs to a different source or session, or the preview cannot be proven current
- **THEN** the bridge SHALL delegate to native DSH handling

### Requirement: Durable delivery pause and owner resume

The repeated refusal SHALL mark the batch outcome and persist a pause for future automatic delivery.

#### Scenario: Refusal after the replacement

- **WHEN** the repaired request receives the same refusal again
- **THEN** BotMosire SHALL end the request and pause new automatic delivery while continuing to collect events and preserving the original delivery evidence

#### Scenario: Restart and explicit resume

- **WHEN** the bridge or runtime restarts with a saved pause
- **THEN** it SHALL keep the pause in effect
- **AND** the same owner control SHALL be available through CLI and MCP to inspect and clear it without replaying the failed batch
