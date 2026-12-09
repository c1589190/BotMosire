# Managed DSH Restart and Native Presets

## Why

Agent currently can only trigger DSH restarts as part of a BotMosire release. DSH already supplies a Creator workflow for authoring and installing plugins and presets, while the bound Agent needs a way to apply a native preset to its existing session.

## What Changes

- Add one-call DSH restart and persistent operation status through CLI and MCP.
- List DSH-native presets and select or reset a preset for the bound session using the same restart operation. Use the DSH Creator workflow to author and manage compositions and profile plugins.

## Capabilities

### New Capabilities

- `managed-dsh-lifecycle` — Restart only the managed DSH process and check its durable outcome.
- `dsh-session-preset-selection` — Apply and recover a DSH-native preset selection on the bound BotMosire session.

### Modified Capabilities

## Impact

Touches the BM supervisor, DSH runtime adapter and bridge, and CLI/MCP management tools. Existing sessions keep their stored DSH preset identity. A managed selection applies only to the bound session.
