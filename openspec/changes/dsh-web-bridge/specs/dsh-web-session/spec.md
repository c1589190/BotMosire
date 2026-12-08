## ADDED Requirements

### Requirement: Native session delivery

BotMosire SHALL supervise a dedicated DSH Web profile and use the persisted session binding for Inbox delivery.

#### Scenario: Manual turn in progress

- **WHEN** the bound session is busy
- **THEN** the bridge SHALL defer the Inbox batch until that session is idle

#### Scenario: Host restart with an uncertain batch

- **WHEN** an earlier dispatch intent exists without matching session evidence
- **THEN** the bridge SHALL retain the batch for reconciliation without injecting it again

### Requirement: Evidence and operator controls

The bridge SHALL report session readiness and separate acceptance from terminal outcome using session evidence.

#### Scenario: Agent calls local tools

- **WHEN** the DSH Agent calls the BotMosire MCP server
- **THEN** the owner may query status or request cancellation of the bound session
