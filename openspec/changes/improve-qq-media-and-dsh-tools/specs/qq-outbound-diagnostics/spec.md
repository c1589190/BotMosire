## ADDED Requirements

### Requirement: Preserve evidence for outbound QQ operations

BotMosire SHALL return and persist the upstream explanation and the stage of a write attempt whenever available.

#### Scenario: OneBot returns a failure explanation

- **WHEN** a QQ write returns a correlatable OneBot failure reply
- **THEN** the owner SHALL be able to read the action, provider status, retcode and bounded original message and wording in the initial result and by operation ID after restart

#### Scenario: The write outcome cannot be determined

- **WHEN** the connection times out or closes after dispatch might have occurred
- **THEN** the delivery outcome SHALL remain unknown with the corresponding transport diagnostic
- **AND** repeated requests with the same operation ID SHALL return that receipt without dispatching again

#### Scenario: An old database has numeric-only receipts

- **WHEN** it is opened by the new runtime
- **THEN** old receipts SHALL remain readable and the new fields SHALL be populated only for attempts with corresponding evidence
