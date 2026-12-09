# DSH Session Preset Selection

## Purpose

Apply a preset authored with DSH's native Creator workflow to the existing session under BotMosire supervision.

## ADDED Requirements

### Requirement: Apply registered DSH presets

The Agent and CLI SHALL be able to list native presets and request an existing preset or the session's original preset.

#### Scenario: The Agent applies a Creator-authored preset

- **WHEN** the caller selects a healthy DSH-native preset
- **THEN** BotMosire SHALL restore the original session with the selected composition and report the effective preset
- **AND** the session's original preset SHALL remain available through reset

#### Scenario: The selected preset cannot restore the session

- **WHEN** the activated selection fails the restart readiness checks
- **THEN** BotMosire SHALL restore the preceding selection and record the recovery outcome
