## Context

Linux and Node.js form the initial runtime. Phase one exercises the loop without a model or external IM account.

## Goals / Non-Goals

**Goals:** Child supervision, persisted delivery, repeatable recovery and local observation.

**Non-Goals:** Live DSH, OneBot, MCP transport and platform send operations belong to subsequent phases.

## Decisions

- Use TypeScript, Node child-process IPC and the built-in SQLite driver. The Inbox child owns database writes and transactions. SQLite tables track messages, session binding and batches.
- Use kernel locks on stable files for the supervisor and Inbox writer. Child processes stop on parent IPC disconnect. Each child handle carries a generation.
- Use a private runtime-directory mailbox for local commands and an atomic status snapshot. This works without binding sockets in the development sandbox.
- The simulated Agent resumes a single active batch by ID. Acceptance and completion carry independent evidence. Simulation has no platform side effects.

## Risks / Trade-offs

The local mailbox is a same-user control channel. Recovery of a real host turn needs host-specific evidence and will be designed with the DSH adapter.
