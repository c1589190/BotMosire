## ADDED Requirements

### Requirement: Single runtime owner

The runtime SHALL supervise independent Inbox, simulated source and simulated Agent processes under one owner per data directory.

#### Scenario: Duplicate startup

- **WHEN** another supervisor opens the same active data directory
- **THEN** it SHALL exit with an error while the active supervisor remains available

#### Scenario: Agent restart

- **WHEN** the simulated Agent exits unexpectedly
- **THEN** the supervisor SHALL restart it with a new generation while Inbox and source remain available

### Requirement: Local runtime control

The CLI SHALL expose status, simulated source publication and a source tool, as well as simulated Agent pause and resume.

#### Scenario: Status while the Agent is offline

- **WHEN** the operator stops the simulated Agent intentionally
- **THEN** status SHALL show the Agent offline and accept simulated source events
