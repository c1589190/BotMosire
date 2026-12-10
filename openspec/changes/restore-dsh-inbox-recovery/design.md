## Context

The bridge tags each bound-session followup with the Inbox batch ID. DSH owns the request-error waterfall and maintains a journal separate from its model-visible surface. The supervisor owns pending batch dispatch.

## Goals

Restore bma3's scoped recovery, keep an auditable pause across restart and give the owner one status and resume operation available both through CLI and MCP.

## Decisions

- Use the native `agent/request-error` hook and match the bound session, current first step, exact DeepSeek failure signature and current non-debug Inbox preview. Require the preview to be visible and owned by the batch before appending a native single-node replacement. Flush it before asking DSH to retry.
- Track the retry through the replacement's stable message ID and reference to the original event. Write a private delivery-pause record before returning a terminal refusal. Keep a pending pause in the bridge if storage is temporarily unavailable and retry persistence in the bridge tick.
- Check the pause before claiming or issuing new offers. Reconcile an already active batch while paused. Keep collection, explicit panel processing, DSH Web and owner operations available. Resume clears the pause without automatically replaying its failed batch.
- Keep the shared pause in the runtime directory so both the current bridge and the supervisor can read it. The bridge produces the pause, and the owner clears it via the supervisor. The current batch and supported hook are visible in diagnostics.

## Risks and verification

DSH request and session interfaces can vary by version. Exercise the recovered and repeated-refusal paths against local DSH Web with a synthetic provider. Verify that unrelated failures retain native behavior, the original journal and batch survive, and the CLI and MCP resume controls can be used on an existing session.
