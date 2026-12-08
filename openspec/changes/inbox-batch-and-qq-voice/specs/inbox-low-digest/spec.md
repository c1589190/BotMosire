## ADDED Requirements

### Requirement: Coalesce low-priority turns

Ordinary QQ group messages SHALL accumulate for a default interval of two hours before an independent low-priority digest.

#### Scenario: A busy group continues to send messages

- **WHEN** ordinary group messages continue to arrive within the interval
- **THEN** the first pending arrival SHALL keep its deadline
- **AND** one digest SHALL carry the due backlog without creating extra turns for overflowing entries

#### Scenario: The service restarts with a low-priority backlog

- **WHEN** BotMosire restarts before the digest deadline
- **THEN** the remaining delay and the previous low-priority turn limit SHALL be preserved

#### Scenario: A direct mention arrives while a digest is waiting

- **WHEN** a directly addressed message is ready
- **THEN** it SHALL be eligible for delivery before the waiting low-priority digest
