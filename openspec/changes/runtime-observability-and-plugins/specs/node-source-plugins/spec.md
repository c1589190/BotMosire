## ADDED Requirements

### Requirement: Provide a managed Node plugin context

BM SHALL provide Inbox publication, panel reads, confirmation, OneBot subscription and actions, and Agent tool registration to local Node plugins.

#### Scenario: Load or unload a plugin through CLI or Agent

- **WHEN** a plugin is activated or removed
- **THEN** it SHALL register or withdraw its subscriptions and tools without restarting BM or DSH
- **AND** calls admitted before unload SHALL complete or report interruption with their normal operation receipts

### Requirement: Ship a plugin for HTTP publication

A loadable plugin SHALL implement authenticated Inbox publication over HTTP using the same Node context.

#### Scenario: An external website retries an event

- **WHEN** a publisher retries an event ID while DSH is offline
- **THEN** HTTP SHALL return the same persisted Inbox receipt
- **AND** recovery SHALL offer that event once

#### Scenario: The HTTP plugin is unloaded

- **WHEN** the plugin is removed
- **THEN** its listener SHALL close
- **AND** previously accepted events SHALL remain available for delivery
