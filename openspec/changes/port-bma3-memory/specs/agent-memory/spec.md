## ADDED Requirements

### Requirement: Agent-authored notebook

BM SHALL expose `memory_write`, `memory_search`, `memory_view`, and `memory_rate` with the bma3 request and reading fields. Notes SHALL be persistent and retrieved on explicit request. Lookup SHALL prioritize exact matching tags, cover two-character Chinese terms, and omit muted entries from search while allowing direct view.

#### Scenario: Capture and find a durable note

- **WHEN** the Agent writes a note, the runtime restarts, and the Agent searches for a matching term
- **THEN** the results SHALL contain the note's ID and digest, and reading by ID SHALL return the original content and provenance

#### Scenario: Import a text file as notes

- **WHEN** the caller selects a bounded text file within the instance's supported media directories
- **THEN** BM SHALL store all chunks as one transaction and return the assigned IDs

### Requirement: Readable bounded DSH context

BM SHALL offer `memory_context` for a bound DSH session's rolling context copy, including a digest catalog, single-event detail and text export. When the bound session has no copy, BM SHALL select the most recent archived session automatically.

#### Scenario: Browse a completed turn

- **WHEN** a DSH turn has finished and the bridge has copied its readable events
- **THEN** a caller can read their catalog and detail through the original tool shape independent of DSH lifecycle

### Requirement: bma3 notebook snapshot import

The operator SHALL be able to import a read-only bma3 SQLite source into an unused memory database path. BM SHALL preserve original note IDs, text, metadata and archived context and SHALL identify imported bma3 message-board references without binding them to a coincident BM message sequence.

#### Scenario: Import committed WAL data

- **WHEN** bma3 has committed notes stored in its WAL and the destination has no memory database
- **THEN** the published snapshot SHALL include the committed notes, and the source SHALL retain its data

#### Scenario: An existing BM notebook is present

- **WHEN** the operator tries importing into an existing memory database path
- **THEN** BM SHALL reject the import and keep the destination intact
