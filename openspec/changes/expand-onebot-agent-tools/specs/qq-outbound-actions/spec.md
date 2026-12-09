# QQ Outbound Actions

## Purpose

Let the Agent send complete QQ messages and manage their delivery through the same account-scoped operations as the owner.

## ADDED Requirements

### Requirement: Structured QQ messages

The Agent SHALL be able to send to a chosen conversation or reply to a stored message with the structured content types available on that account.

#### Scenario: A reply contains a caption, an image and a mention

- **WHEN** the Agent submits supported text, image and mention segments with a same-conversation reference
- **THEN** QQ SHALL receive the ordered segments together with the native quote
- **AND** the tool SHALL return the recorded operation and provider receipt

#### Scenario: A reference points to another conversation

- **WHEN** an outbound quote or forward reference fails the account or conversation requirements for that operation
- **THEN** validation SHALL fail before dispatch

### Requirement: Durable delivery and recall

Before dispatching a QQ write, BotMosire SHALL record its operation key and intent. The caller SHALL be able to retrieve the delivery or recall result using that key.

#### Scenario: The provider may have received a send

- **WHEN** a connection drops before a send receipt is known
- **THEN** retrying the same operation SHALL return its stored uncertain outcome without a second provider request

#### Scenario: QQ confirms recall

- **WHEN** a confirmed outbound message is successfully recalled
- **THEN** history SHALL retain the original record and expose the recall result

#### Scenario: An existing caller submits a text reply

- **WHEN** the Agent uses the existing text-only tool arguments
- **THEN** its destination and operation semantics SHALL remain valid
