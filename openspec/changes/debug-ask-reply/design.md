## Context

Inbox already delivers durable batches to one bound DSH session. The bridge registers the BotMosire MCP tools with DSH.

## Goals

Return text to the operator who asked the question and preserve the result for later inspection. Reuse the Inbox turn lifecycle, the existing control channel, and the MCP connection.

## Decisions

- Store the request and its Inbox message in one SQLite transaction. A caller may supply a stable request ID for retries. A repeated ask with identical parameters returns the saved request.
- Offer debug questions individually, ahead of waiting ordinary messages. An active turn keeps its slot. Once a question expires, the plugin skips it if no submission intent was created. A question already submitted to DSH follows the usual turn lifecycle.
- Include the request ID and answer instructions in the debug prompt. The agent uses `debug_reply` to persist the answer. The first answer wins and an identical retry is idempotent.
- Use the local CLI through SSH for remote operators. CLI result lookup reads the private SQLite database and works when the supervisor or DSH is offline. A waiting client polls the saved result through restarts.

## Trade-offs

A completed DSH turn without a reply leaves the request pending until its deadline. Submitted questions remain in DSH session history.
