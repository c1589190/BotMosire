## 1. Notebook and migration

- [x] 1.1 Implement bma3-compatible SQLite note storage, search, feedback, file imports and read-only snapshot migration.
- [x] 1.2 Expose the same five memory operations to the Agent via MCP and the owner via CLI.

## 2. DSH context

- [x] 2.1 Persist bounded context from the existing DSH bridge and expose the legacy catalog, detail and export format.

## 3. Acceptance

- [x] 3.1 Verify the legacy tool shapes, a legacy SQLite fixture including WAL data, and the running BM context path. Document usage and migration.

`npm test` passed all 15 tests. The legacy-schema fixture leaves notes and session data in its committed WAL before opening the migration CLI. It verifies note identity, reading fields and pagination, Chinese tag and text retrieval, source provenance, mute and feedback, text file import, and archived context catalog, detail and export after migration.

An isolated local DSH Web 0.2.2-rc.5 run with a deterministic model adapter and simulated OneBot exercised Agent calls to `memory_write`, `memory_search` and `memory_context` over MCP. The original session's captured event could be opened and exported. The note and captured event were still readable after the Agent requested a DSH restart. Production data was outside this acceptance run.
