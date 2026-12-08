## Context

An existing Inbox sequence identifies a persisted inbound message. The original account, conversation, platform identifier and segments are available on QQ messages. The runtime also records confirmed text sends.

## Decisions

- **Media** is attached to one saved message and segment. The OneBot source resolves it for the recorded account and conversation. It returns a private local image path for the host's image reader. Long images can be cut into bounded slices using FFmpeg. Merged-forward nodes use the same segment representation and may be read one page at a time.
- **The panel** describes pending work. It groups messages by source and conversation and surfaces direct mentions. Each panel revision records the exact sequences it showed. Acknowledging that revision is atomic and idempotent. New arrivals stay pending. Host acceptance and completion remain separate records.
- **History** describes messages in a conversation ordered by their local sequence. It includes received messages and confirmed outgoing text. Quote lookup uses the same account and conversation, resolving a matching local message and its neighbors. Legacy confirmed sends are indexed in local import order because their original operation timestamps were not saved.

## Trade-offs

An OneBot provider on another machine may return only its own local file path. Image retrieval requires image bytes or a supported download URL. The message board shows records known to this BotMosire instance and reports a missing quote when its original is outside that history.
