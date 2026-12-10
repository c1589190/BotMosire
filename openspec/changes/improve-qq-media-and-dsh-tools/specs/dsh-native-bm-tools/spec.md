## ADDED Requirements

### Requirement: Use a single compact BotMosire tool catalog in DSH

BotMosire SHALL register the models' tool names as `bm_<tool>` via the DSH native registry on supported hosts.

#### Scenario: Resume an old session or open a new one in the BM profile

- **WHEN** DSH builds the current tool catalog
- **THEN** it SHALL expose a single canonical set of BotMosire names and send validated calls through the existing command handling
- **AND** the prior session journal SHALL remain readable

#### Scenario: Standalone MCP and staged upgrades

- **WHEN** an external MCP client or an earlier bridge version uses the BotMosire stdio endpoint
- **THEN** it SHALL continue to use the existing raw MCP names and compatible result contracts
