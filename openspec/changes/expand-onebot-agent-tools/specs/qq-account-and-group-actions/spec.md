# QQ Account and Group Actions

## Purpose

Give the Agent structured access to the QQ management operations available to the instance owner's configured account.

## ADDED Requirements

### Requirement: Structured management tools

The Agent SHALL be able to invoke supported operations on QQ requests, relationships, groups, files, albums and account settings through scoped targets.

#### Scenario: The account has permission to decide an invitation

- **WHEN** the Agent approves or rejects a stored QQ request using its reference
- **THEN** the source SHALL execute it with the receiving account and return the recorded outcome

#### Scenario: A batch contains items with different results

- **WHEN** the Agent requests a supported batch operation
- **THEN** the result SHALL show each target's outcome or explicitly identify the aggregate result the provider can prove

#### Scenario: An action requires a role the account does not have

- **WHEN** the provider rejects a write for insufficient permission
- **THEN** the tool SHALL return permission denied without recording a successful change

### Requirement: Provider owner operations

Provider configuration, credential-dependent workflows and lifecycle operations SHALL use owner-authorized interfaces tied to the same account configuration used by the source.

#### Scenario: A business operation uses a provider credential internally

- **WHEN** an authorized operation needs an upstream credential
- **THEN** the executor SHALL use it within that operation and return the business result without including the credential in tool output or logs

#### Scenario: A provider cannot perform a housekeeping action

- **WHEN** a lifecycle action is a stub or is unavailable for the deployed provider
- **THEN** the owner interface SHALL report that outcome without claiming that the provider changed state
