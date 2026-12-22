## ADDED Requirements

### Requirement: Explicit Pi host selection and binding

BotMosire SHALL accept an explicit Pi host selection by session file and SHALL bind one Pi session ID, canonical path, and host metadata without falling back to mock.

#### Scenario: Startup validation

- **WHEN** the operator starts `run --pi-session FILE` with a valid Pi 1.10.x or 1.11.x executable and a persisted Pi session whose header cwd matches
- **THEN** BotMosire SHALL start the Inbox, sources, and one Pi host using a dedicated data directory and record binding key `pi:<id>`, host `pi`, and the canonical session path

#### Scenario: Invalid selection or session

- **WHEN** Pi options are mixed with DSH or manual-agent options, Pi is missing or incompatible, or the session file is missing, corrupt, empty, or bound to another host/session/file
- **THEN** BotMosire SHALL fail before starting a fallback host and report a specific diagnostic

#### Scenario: Writer handoff during a Pi restart

- **WHEN** the previous Pi writer is still releasing its session lock during a bridge reload
- **THEN** the replacement SHALL wait up to 2 seconds for the lock and SHALL never write concurrently. If the host exits before the handshake while the lock remains held, the reload SHALL report contention promptly.

#### Scenario: Single writer across data directories

- **WHEN** another data directory tries to bind the same canonical Pi session file while an instance is active
- **THEN** the second instance SHALL fail instead of starting a second writer

### Requirement: Managed Pi TUI process and IPC ownership

BotMosire SHALL run Pi TUI in an instance-private tmux service and SHALL verify ownership before adopting or reclaiming a surviving process after supervisor loss.

#### Scenario: Supervisor restart with surviving Pi

- **WHEN** the supervisor dies while the private tmux server and Pi process remain alive
- **THEN** the next supervisor SHALL validate the owner record, process identity, tmux socket ownership, extension handshake, session, and heartbeat before adopting the same Pi PID and host generation

#### Scenario: Stale ownership or crashed Pi

- **WHEN** ownership cannot be verified, the tmux server exits, the Pi process dies, or startup times out
- **THEN** BotMosire SHALL keep old instance isolation, reclaim only its verified private tmux server, and start a fresh generation with backoff without touching personal tmux

### Requirement: Session protection and terminal UI interaction

The Pi extension SHALL protect the bound session and branch while allowing SSH terminal attachment and detachment.

#### Scenario: Attach and detach

- **WHEN** an operator attaches through `botmosire pi attach` or the private tmux socket and later disconnects
- **THEN** the Pi PID, session ID, and host generation SHALL remain unchanged and message processing SHALL continue

#### Scenario: Session replacement or branch change

- **WHEN** `/new`, `/resume`, `/fork`, `/clone`, or `/tree` is requested while managed
- **THEN** the extension SHALL cancel the operation and report a binding-protection violation; unexpected path, session ID, or branch changes SHALL pause delivery with recovery guidance

#### Scenario: Reload

- **WHEN** `/reload` runs
- **THEN** the old extension instance SHALL be disposed and exactly one replacement SHALL connect to the same Pi process and bound session

#### Scenario: Quit and explicit shutdown

- **WHEN** `/quit` ends Pi, the supervisor SHALL restart a fresh generation on the same bound session
- **AND WHEN** the supervisor receives an explicit shutdown signal
- **THEN** it SHALL stop the private tmux server, clear host ownership, and release the session lock

### Requirement: Inbox delivery evidence and crash recovery

BotMosire SHALL inject only while the Pi session is idle and exclusive, SHALL identify deliveries by batch ID and recovery round through structured session entries, and SHALL persist terminal evidence before completing Inbox.

#### Scenario: Busy or raced input

- **WHEN** Pi is busy, has queued input, or has a blocking UI prompt
- **THEN** new Inbox work SHALL remain persisted and queued and SHALL be scheduled after Pi becomes idle instead of being sent as steering or merged into another batch

#### Scenario: Accepted and terminal evidence

- **WHEN** the structured `custom_message` with matching batch ID and recovery exists in the session
- **THEN** BotMosire SHALL accept the batch once; when the matching `botmosire-turn` terminal entry exists, it SHALL persist terminal evidence and idempotently finish Inbox with the recorded outcome including retry success, retry exhaustion, tool turns, and aborts

#### Scenario: Uncertain recovery

- **WHEN** an intent plus an injecting marker exists without a session entry, or an accepted batch lacks terminal evidence after a crash or host generation change
- **THEN** BotMosire SHALL pause delivery with a specific reason (`INJECTION_UNKNOWN` or `TERMINAL_UNKNOWN`) and SHALL NOT replay or mark the batch successful; explicit resume SHALL validate expected batch, recovery, and generation before closing the reviewed batch

#### Scenario: Stale evidence or old recovery rounds

- **WHEN** a receipt comes from an old connection, an abandoned branch, another recovery round, or a human turn without the owned batch entry
- **THEN** it SHALL NOT advance or complete the current batch

### Requirement: Native tools, control plane, and explicit capability boundaries

The Pi extension SHALL reuse BotMosire's shared tool dispatch and management interface while reporting DSH-only capabilities as unavailable.

#### Scenario: Tools and plugins

- **WHEN** a model or operator invokes a `bm_*` tool through Pi
- **THEN** it SHALL use the same names, schema validation, execution, cancellation signal, image result handling, and plugin tool hot load/unload behavior as existing hosts

#### Scenario: Control and QQ tools

- **WHEN** operators or the Agent call debug ask/reply, cancel, lifecycle restart, model get/list/set/restore, Inbox delivery status/resume, or QQ send/reply tools
- **THEN** Pi SHALL use the existing Inbox ledger, return operation IDs for deferred restart, preserve single-send operation idempotency, and reject unsafe busy model changes with a reason

#### Scenario: Deferred Pi selection

- **WHEN** an operator or Agent sets or restores a model while Pi is busy
- **THEN** BM SHALL persist the selection for the bound session and apply it when idle before the next Inbox injection, or reject an explicitly immediate change

#### Scenario: Model health and recovery after native retries

- **WHEN** Pi settles an Inbox batch after a model error
- **THEN** BM SHALL expose deduplicated health through CLI and Agent tools and only initiate failover for eligible failures when enabled
- **AND** BM SHALL exclude content refusals and cancellations, pause for explicit resume without an eligible candidate, and allow at most one continuation with positive evidence that no tool started
- **AND** BM SHALL retain failed tool batches for review without replay during recovery

#### Scenario: DSH-only operations on Pi

- **WHEN** DSH presets or DSH launch configuration are invoked directly through CLI, MCP, or Pi tools
- **THEN** BotMosire SHALL report a clear capability limitation and SHALL NOT execute a DSH-specific action

### Requirement: Pi persona and managed upgrades

Pi SHALL preserve independent system and workspace instructions and expose the same staged upgrade actions to the CLI and Agent.

#### Scenario: Prompt assembly

- **WHEN** a bound workspace provides systemprompt.md and AGENTS.md
- **THEN** Pi SHALL use the custom system prefix and include the workspace instructions once, reporting file hashes without exposing their contents in status

#### Scenario: Staged bridge replacement

- **WHEN** a verified BM runtime replaces the old runtime and the operator then switches the Pi bridge
- **THEN** BM SHALL drain active work, preserve the old bridge during runtime replacement, check the new bridge against the original session and source process, and recover the previous selection on failure

#### Scenario: Host selection

- **WHEN** an Agent requests a Pi host change
- **THEN** BM SHALL require a prepared candidate with an isolated preflight, preserve the session, and record switch and rollback outcomes

### Requirement: Memory context and observability

BotMosire SHALL map Pi session entries to the memory context copy and SHALL report host status and resource metrics.

#### Scenario: Context mapping

- **WHEN** Pi appends user, assistant, tool result, inbox custom message, or compaction entries
- **THEN** BotMosire SHALL map them with stable sequence IDs, redact secrets, deduplicate repeated scans, and preserve incremental updates across restarts

#### Scenario: Status and metrics

- **WHEN** status or metrics are read
- **THEN** they SHALL show Pi busy/idle state, pause reason, binding, host/extension generation, restart count, and an agent resource group rooted at the private tmux server covering Pi, tool children, and tmux
