## Decisions

- Verify the archive SHA-256 before extracting it under an owner-configured release root. Confirm the CLI version and bridge entry before marking a release staged.
- Submit each change to a separate systemd user unit. Respond with its operation ID before waiting for the requesting Agent's turn to finish. Record results outside both processes.
- Pause new automatic Inbox offers during the handoff. Finish the active turn before switching. Preserve the Inbox database and host acceptance evidence. Scope each pause to its operation and give it a deadline.
- Select the runtime and DSH bridge independently. The runtime phase restarts the managed service with the previous bridge and resumes the same session. The bridge phase recycles the DSH child and reconnects MCP while the runtime and source workers keep running.
- Verify runtime version, bridge identity, a new DSH process with the same session, MCP, and the configured source before recording success. Restore the previous selections on a failure.
- Bootstrap from v0.1.1 using the staged helper and the Agent's shell tool. That version lacks the pause protocol. The first handoff uses a sustained idle verification. Later phases require an acknowledged pause.

## Trade-offs

The managed DSH process can restart on either phase. The native session continues from persisted state. A brief source interruption occurs in the runtime phase. The bridge phase preserves the OneBot connection.
