## Context

The Inbox and DSH bridge can already operate under one supervisor.

## Goals / Non-Goals

Deliver the OneBot conversation loop and record parity evidence for the BMA3 core paths.

## Decisions

- Use a private config and an authenticated forward WebSocket with echo-correlated actions.
- Persist messages by account, conversation and message identifier. Private messages and group mentions can wake the Agent.
- Record a send before calling the provider. Timeouts and ambiguous responses remain UNKNOWN, including across restart.
- Use the approved QQ targets for live validation and leave the previous DSH deployment recoverable.

## Risks / Trade-offs

A provider may not replay frames missed during disconnection. Live validation must distinguish an observed receipt from an outbound action response.
