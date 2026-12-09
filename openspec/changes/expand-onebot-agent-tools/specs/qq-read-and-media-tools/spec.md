# QQ Read and Media Tools

## Purpose

Let the Agent locate conversations, people, messages and attachments across local records and provider-supported reads.

## ADDED Requirements

### Requirement: Directory and message discovery

The Agent SHALL be able to inspect and page QQ contacts, groups, group members, stored messages, and provider history through their configured account.

#### Scenario: Only provider history contains a requested message

- **WHEN** the provider can return an older page for the selected conversation
- **THEN** the result SHALL identify its origin and include the provider's next position when known
- **AND** reading the page SHALL leave live notification and acknowledgment state intact

#### Scenario: An already delivered mention is requested

- **WHEN** the Agent queries mentions by account, conversation or date
- **THEN** the result SHALL include matching retained mentions from finished batches with stable message references and delivery state

### Requirement: Inspect supported attachments

The Agent SHALL be able to open supported media and files by a scoped message reference, including a forwarded node when available.

#### Scenario: A provider runs on another machine

- **WHEN** a provider serves media bytes or a usable download reference
- **THEN** the tool SHALL return a local artifact or usable media result with its content type

#### Scenario: A requested transcription is unavailable

- **WHEN** the selected transcription route cannot obtain or decode a voice message
- **THEN** the tool SHALL give a specific capability, configuration or processing error
