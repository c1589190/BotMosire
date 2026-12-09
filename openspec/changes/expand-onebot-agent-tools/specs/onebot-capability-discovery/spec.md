# OneBot Capability Discovery

## Purpose

Give the Agent an account-specific view of QQ operations and of the evidence available for each provider capability.

## ADDED Requirements

### Requirement: Account-specific capability evidence

The Agent and CLI SHALL be able to discover the provider, version, connection state, available QQ tools and capability evidence for each configured account.

#### Scenario: A provider registers an action that has not been exercised

- **WHEN** the pinned provider registry shows an action but no successful account-specific result has been observed
- **THEN** discovery SHALL show the action as registered with verification pending

#### Scenario: A read action times out

- **WHEN** a read probe receives no response before its deadline
- **THEN** discovery SHALL retain the timeout evidence without treating it as an unsupported action

#### Scenario: A provider rejects a known action

- **WHEN** the provider distinctly reports that the action is unavailable on this connection or that the account lacks permission
- **THEN** discovery SHALL report the applicable account-scoped reason

### Requirement: Shared capability routing

Agent and CLI tools SHALL apply the same account selection, capability mapping and permission checks.

#### Scenario: An Agent can use two QQ accounts

- **WHEN** the requested operation has no unambiguous account in its target or message reference
- **THEN** the caller SHALL select an account before any provider call occurs

### Requirement: Versioned coverage inventory

Each canonical action in the supported provider registry SHALL map to a structured tool family, an owner operation or an explicit unavailable capability with a reason.

#### Scenario: A provider version introduces an action

- **WHEN** a new provider registry is reviewed for support
- **THEN** the coverage inventory SHALL show which module owns every addition and expose serviceable actions through the shared tool catalogue
