# DSH Session Model Selection

## Purpose

允许主 Agent 和所有者调整绑定会话的模型和推理投入，并确认后续请求实际使用的模型与档位。

## ADDED Requirements

### Requirement: Control the bound session's model

The CLI and Agent SHALL be able to inspect the model and reasoning effort, list the available routes and their supported efforts, and change or restore the selection of the bound session.

#### Scenario: Change the model and effort from a tool call

- **WHEN** the Agent selects a model and supported effort in its current session
- **THEN** DSH SHALL record the selection for the next model step that has yet to be prepared
- **AND** the existing session history and profile-wide default SHALL retain their identities and settings

#### Scenario: Request an unsupported effort

- **WHEN** the provider does not advertise the chosen effort for the selected model
- **THEN** the request SHALL fail before recording a new selection

#### Scenario: Resume after an upgrade or restart

- **WHEN** the managed session is resumed
- **THEN** it SHALL recover its recorded selection and the status SHALL distinguish the next choice from the latest model request
