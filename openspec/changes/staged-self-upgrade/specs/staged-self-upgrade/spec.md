## ADDED Requirements

### Requirement: Verify a release before changing the runtime

BotMosire SHALL check the archive digest and version before selecting a staged release.

#### Scenario: The archive does not match the expected digest

- **WHEN** the Agent prepares a release with a mismatched archive
- **THEN** the active runtime and bridge selections SHALL remain intact

### Requirement: Independently execute a two-phase upgrade

The Agent SHALL be able to request the runtime and bridge changes separately. Each request SHALL return a durable operation ID before the current turn is interrupted.

#### Scenario: The supported runtime enters maintenance

- **WHEN** the upgrade executor requests a maintenance window
- **THEN** Inbox SHALL retain new events without starting a new batch and SHALL reconcile the current batch before reporting that the session can be restarted
- **AND** dispatch SHALL resume after the maintenance window ends

#### Scenario: The external runtime is replaced

- **WHEN** the Agent requests a staged runtime and its current turn finishes
- **THEN** the service SHALL restart on the new runtime with its prior bridge and resume the same DSH session

#### Scenario: The Agent replaces its bridge after runtime recovery

- **WHEN** the restored Agent requests the staged bridge
- **THEN** BotMosire SHALL recycle DSH, resume the same session, and reconnect MCP without restarting the runtime or source worker

#### Scenario: The candidate does not become ready

- **WHEN** a phase fails its readiness checks
- **THEN** the executor SHALL restore its prior selection and record the recovery result
