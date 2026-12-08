## ADDED Requirements

### Requirement: Durable intake and immutable batches

Inbox SHALL persist the session binding, messages and delivery state in SQLite. Intake SHALL acknowledge committed messages and deduplicate by source and event identity.

#### Scenario: Duplicate and late events

- **WHEN** an event is submitted twice and another event arrives after a batch is offered
- **THEN** only one copy of the duplicate SHALL be stored and the late event SHALL appear in a subsequent batch

### Requirement: Distinct acceptance and completion

Inbox SHALL track acceptance and completion separately and process repeated confirmations idempotently.

#### Scenario: Recovery during a simulated run

- **WHEN** the simulated Agent stops after accepting a batch and later restarts
- **THEN** the runtime SHALL resume the persisted batch identity before processing later batches
