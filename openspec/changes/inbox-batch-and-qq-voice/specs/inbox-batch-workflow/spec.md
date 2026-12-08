## ADDED Requirements

### Requirement: Batch review and acknowledgment

The operator and agent SHALL be able to page pending messages and direct mentions in a filtered Inbox scope and acknowledge the reviewed work in a batch.

#### Scenario: A partial selection is acknowledged

- **WHEN** the agent submits positions, a range or message sequences belonging to a saved panel revision
- **THEN** only the selected entries in that revision SHALL be acknowledged
- **AND** a duplicate selection SHALL return its previous result

#### Scenario: An operator acknowledges a source backlog

- **WHEN** the operator supplies a filter and a sequence boundary returned by a panel
- **THEN** the matching pending entries through that boundary SHALL be acknowledged
- **AND** later entries SHALL remain pending
