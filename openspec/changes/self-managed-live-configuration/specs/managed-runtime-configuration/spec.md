# Managed Runtime Configuration

## Purpose

让实例所有者及其 Agent 按相同接口调整托管运行参数，并根据对应组件确认的结果判断何时生效。

## ADDED Requirements

### Requirement: Edit instance configuration through the owner control plane

The owner CLI and Agent MCP SHALL expose the same readable configuration, grouped update and reset operations, effective settings and credential redaction.

#### Scenario: Adjust automatic Inbox delivery

- **WHEN** the owner changes the low-priority interval or disables automatic low-priority delivery
- **THEN** Inbox SHALL apply the new schedule to unclaimed messages while preserving active batches and accumulated messages
- **AND** the override SHALL survive a restart

#### Scenario: Update OneBot accounts

- **WHEN** the owner changes policies or connection settings
- **THEN** retained connections SHALL use the new policies in place
- **AND** changed connections SHALL be checked before replacing active sources, with buffered events retained
- **AND** failed connection checks SHALL preserve the previous settings

#### Scenario: Change DSH launch options

- **WHEN** the owner changes the Web port, profile, or home
- **THEN** the request SHALL return an operation ID and use the managed drain and restart flow
- **AND** failure to restore the bound session and MCP SHALL restore the preceding options
