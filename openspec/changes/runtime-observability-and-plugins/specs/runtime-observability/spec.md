## ADDED Requirements

### Requirement: Expose a bounded runtime snapshot

BM SHALL sample CPU and memory for the managed process tree and report recent pipeline timing, backlog and restart counts.

#### Scenario: Query while DSH is offline

- **WHEN** BM is available and DSH is busy, offline or stale
- **THEN** CLI and Agent status surfaces SHALL distinguish those states and show the sampling time of available metrics

### Requirement: Reply to trusted QQ operators

BM SHALL accept private `/debug` from configured QQ senders and reply through OneBot using the existing outbound ledger.

#### Scenario: Change the trusted user list

- **WHEN** the owner or Agent updates the debug settings
- **THEN** the new authorization SHALL apply without a process restart

#### Scenario: DSH cannot answer

- **WHEN** a trusted sender requests status during a DSH outage
- **THEN** BM SHALL reply with the runtime snapshot without waking the model
- **AND** duplicate events SHALL reuse the same outbound operation

### Requirement: Recover process and bridge failure

BM SHALL reuse its DSH lifecycle and systemd for the applicable failure domain.

#### Scenario: A bridge stops reporting

- **WHEN** the managed DSH bridge remains stale beyond its recovery deadline outside maintenance
- **THEN** BM SHALL recover that DSH process group and retain the original Inbox binding
- **AND** a live long-running model turn SHALL retain its session

#### Scenario: The service fails

- **WHEN** the main process and DSH fail within a managed systemd unit
- **THEN** the deployment SHALL be able to restart the service and recover the pending Inbox and session from disk
