# Managed DSH Lifecycle

## Purpose

Let a bound Agent request its own DSH restart in one call and inspect the outcome after reconnecting.

## ADDED Requirements

### Requirement: Durable DSH restart

BotMosire SHALL return a persisted operation ID and restart the managed DSH process after the current bound session drains.

#### Scenario: Agent requests a restart during its turn

- **WHEN** the Agent requests a DSH restart
- **THEN** it SHALL receive an operation ID before its turn ends
- **AND** Inbox SHALL retain new events without dispatching them until the same session and MCP are ready on a new DSH generation
- **AND** BotMosire and the source worker SHALL remain running

#### Scenario: The running turn does not drain

- **WHEN** the drain deadline expires
- **THEN** the operation SHALL become failed and Inbox dispatch SHALL resume
