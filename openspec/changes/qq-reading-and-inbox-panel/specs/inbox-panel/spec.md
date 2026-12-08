## ADDED Requirements

### Requirement: Inspect pending Inbox work

The panel SHALL expose pending entries grouped by source and conversation, with direct mentions visible ahead of ordinary entries.

#### Scenario: A new message arrives between read and acknowledge

- **WHEN** the agent acknowledges a panel revision after another message arrives
- **THEN** the acknowledgement SHALL apply only to the entries in that revision
- **AND** the new message SHALL remain pending

#### Scenario: Retry a confirmed acknowledgement

- **WHEN** the same panel revision is acknowledged again
- **THEN** the original acknowledgement SHALL be returned
