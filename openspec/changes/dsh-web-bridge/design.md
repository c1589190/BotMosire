## Context

The supervisor and Inbox already run locally through child IPC. DSH Web runs as an external process under its own profile.

## Goals / Non-Goals

Support the pinned DSH Web profile and its existing presets. Platform messaging and upgrade orchestration follow in later phases.

## Decisions

- Use a generation-scoped private filesystem bridge for offers, cancellation and status. DSH is started under a home lock and uses the supervisor heartbeat as a lease.
- Keep the binding in Inbox. The plugin creates a persistent exclusive intent before submitting a batch to DSH. A later process reconciles that intent against the session event log.
- Treat the matching user-message event as acceptance and the corresponding turn end as terminal. Flush DSH storage before reporting evidence.
- Register owner tools in DSH with its native MCP manager using stdio.

## Risks / Trade-offs

A crash between recording intent and writing DSH evidence leaves an uncertain batch for review. Socket restrictions can limit local verification of the browser and provider stack.
