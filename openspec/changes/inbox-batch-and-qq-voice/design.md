## Context

Bma3 provided a compact overview, expansion, direct-mention evidence, and bulk acknowledgment by IDs or a revision-bound index range. Its investigation found that treating a stale revision as a request to acknowledge the current panel could clear messages the operator never saw. Save the selection itself when creating a BM panel revision.

## Decisions

- **Voice.** The source resolves a voice segment against its stored OneBot account, conversation and message. Prefer provider-converted audio when a QQ record needs Silk decoding. Expose the local WAV and an on-demand transcription tool. Cache a successful transcription by locator. Read configured ASR credentials at runtime. Return the documented transcript and duration, plus language only if the provider supplies it.
- **Batch operations.** Return compact direct-mention entries with a stable sequence, sender, and time when recorded. A page carries a cursor and a sequence boundary. Operators may acknowledge the whole displayed revision, select positions or a range in it, confirm exact message sequences across pages, or explicitly acknowledge a filtered scope up to that boundary. Panel actions update the queue and retain original messages and host delivery evidence.
- **Low-priority delivery.** A new ordinary QQ group message is low priority. Private chats, direct mentions and replies to a confirmed Bot message retain their prompt delivery. The first low entry starts the waiting window. The last low offer and its first acceptance set the rate limit. A low turn freezes one compact digest across the eligible backlog. New low entries arriving later belong to the next window. The scheduler records the deadlines in SQLite. The configured interval can also be disabled or changed at startup.
- Existing stored background-only rows stay in message history. Already persisted urgent and debug work retain the existing scheduling semantics.

## Trade-offs

The digest includes bounded conversation previews and exact counts. Full texts remain available through Inbox or conversation history. Voice retrieval across machines requires a provider download URL or bytes. The transcription call uploads the selected audio to DeepSeek.
