## Decisions

- Sample Linux resources outside the dispatch loop. Bound the sample window and keep local process memory and remote OneBot connection health distinct. Collect durable-write, queue, turn and provider timings at existing boundaries.
- Intercept private QQ debug commands on the BM side. Source and supervisor both check sender identity and the hot configuration for the selected account. Return one deterministic operation receipt per incoming request.
- Run local JavaScript plugins in Node worker threads within the supervisor process. A worker owns its resources. Persist enabled plugins in the data directory, update the common tool catalog after activation, and withdraw subscriptions and tools before disposal.
- Ship Inbox HTTP as a plugin. Use per-publisher credentials and source identities. Successful publication confirms durable ingestion. Bound request size and return a retryable failure when Inbox is unavailable.
- Reuse checked OneBot management commands and the outbound ledger from plugin contexts. Avatar operations store a digest and transmit the image content.
- Track bridge staleness independently of turn length. Reuse DSH process-group cleanup and the existing systemd service model.
