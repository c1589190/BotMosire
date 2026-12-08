## ADDED Requirements

### Requirement: Ask the running Bot

BotMosire SHALL let the local operator queue a question for the bound DSH session and retrieve its answer by request ID. The request and its Inbox message SHALL be committed together.

#### Scenario: Asynchronous question while DSH is busy

- **WHEN** the operator submits a question without waiting while the bound session is busy
- **THEN** the CLI SHALL return a request ID and the question SHALL wait until the DSH session can receive it

#### Scenario: Retry after an ambiguous submission

- **WHEN** the operator repeats an ask using the same request ID and parameters
- **THEN** BotMosire SHALL return the existing request without adding a second message

### Requirement: Durable local reply

The bound agent SHALL be able to answer a pending question with a request ID through the local MCP tool. The first valid answer SHALL remain readable after a restart.

#### Scenario: A question is answered

- **WHEN** DSH calls `debug_reply` for a pending request before its deadline
- **THEN** BotMosire SHALL store the answer and make it visible through the debug CLI

#### Scenario: A question expires

- **WHEN** no answer is saved by the deadline
- **THEN** the CLI SHALL report `EXPIRED` and the MCP tool SHALL reject a new answer
- **AND** a question without a submission intent SHALL NOT be injected into DSH

#### Scenario: Inspect QQ messages

- **WHEN** the operator or agent reads the QQ message board
- **THEN** the QQ results SHALL exclude debug questions and answers
