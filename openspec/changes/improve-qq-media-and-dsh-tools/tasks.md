## Implementation and verification

- [x] 1.1 Preserve QQ provider and transport diagnostics from the source through the operation ledger, CLI and MCP. Verify old database compatibility and unknown-outcome idempotency.
- [x] 1.2 Implement nested media references, direct group-file retrieval and automatic long-image part generation. Verify both CLI and MCP and cover legacy arguments.
- [x] 1.3 Publish DSH-native `bm_*` names from the existing catalog and retain standalone MCP and staged-upgrade compatibility. Verify tool discovery and execution in fresh and resumed DSH Web sessions.
- [x] 1.4 Document the operator tools and run the local suite and end-to-end checks. Record the verification scope.

## Verification

- `npm test` passed all 20 tests. The OneBot fixture covered provider failure wording, receipt reuse, disconnects, nested attachments, inline image bytes and group file downloads. Local FFmpeg generated the full ordered part list for both tall images and phone screenshots.
- DSH Web 0.2.2-rc.5 ran with an isolated profile, a local OneBot fixture and a synthetic model. The original v0.1.6 bridge called the standalone MCP catalog against the new supervisor. The staged bridge reload preserved the supervisor and source processes, recovered the same session and used the native `bm_*` catalog. A fresh session used the same names and `bm_debug_reply` returned an operator response.
