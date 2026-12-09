# DSH Restart and Native Preset Selection

## Context

The existing bridge upgrade already drains Inbox and replaces only the DSH process. The installed DSH 0.2.2-rc.5 Creator preset is `cordis`. DSH's native registry lists and mounts presets. DSH's native live preset selection is limited to sessions that have not started a turn.

## Goals / Non-Goals

- The supervisor owns DSH lifetime and the durable restart result.
- The bridge proves the bound session has drained and flushed, lists native presets, and mounts the selected preset when restoring the session.
- DSH Creator and Plugin Manager own authoring, editing and installing presets and bundles. The BM interface selects a registered preset for one existing session. Profile package transactions remain in DSH.

## Decisions

- Expose `harness_lifecycle(action=restart)`, `harness_preset(action=list|use|reset)` and `harness_operation_status`. The CLI makes the same requests. Restart and preset selection return an operation ID in the initial call.
- Share the existing upgrade lock and maintenance marker. Leave Inbox and configured sources online, reconcile any active batch, and wait for a versioned bridge flush acknowledgement before recycling DSH.
- Store an optional selection in the BM data directory. Mount that native preset on resumption and report the original and effective IDs. Reset returns to the session's original selection. A same-ID explicit selection can apply a newer Creator-authored definition after restoring the session.
- Confirm recovery with a new DSH generation, the bound session and connected MCP. Also verify the selected preset. On selection failure, restore the previous selection and restart DSH with it. Keep the operation receipt independently of the DSH process.
- Keep the bridge separate from the selected preset and reuse the installed Creator workflow. The Bot can temporarily select `cordis` or select a custom preset created in a separate Creator session.

## Risks / Trade-offs

- A broken preset may become visible before it can mount. Check the native registry before cutover and roll back a subsequent boot failure.
- Waiting for a busy Agent is bounded. On drain timeout record failure and release the hold. Existing Inbox intent reconciliation handles uncertain batches after process loss.
- The DSH Web transcript may still display the original preset identity for an existing session. BM reports the effective mounted selection.

## Migration Plan

Start with the recorded native preset. No migration is required for existing BM state. Verify restart and preset selection with an isolated DSH Web profile before production use.
