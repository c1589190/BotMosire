## ADDED Requirements

### Requirement: Account-scoped OneBot intake

The source SHALL authenticate, resolve the account identity, and store supported message frames with their conversation and segments.

#### Scenario: Duplicate private event

- **WHEN** the same account and conversation repeat a message identifier
- **THEN** Inbox SHALL retain one copy

### Requirement: Account-scoped OneBot reply

A reply SHALL use the source message's account and conversation and have a persisted operation identifier.

#### Scenario: Provider outcome is ambiguous

- **WHEN** a send times out or loses its connection before confirmation
- **THEN** the operation SHALL remain unknown and repeating the same operation SHALL return the existing status
