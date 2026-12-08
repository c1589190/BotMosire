## ADDED Requirements

### Requirement: Read QQ voice on demand

The operator and agent SHALL be able to read and transcribe a saved QQ voice segment by its message sequence.

#### Scenario: A voice record is selected for transcription

- **WHEN** the source can retrieve the voice and a DeepSeek ASR credential is configured
- **THEN** BotMosire SHALL return the transcript and duration after format normalization
- **AND** reading the local voice alone SHALL NOT upload it to the ASR service
