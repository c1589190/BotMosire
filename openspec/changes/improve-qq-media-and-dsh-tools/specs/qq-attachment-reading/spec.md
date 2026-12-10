## ADDED Requirements

### Requirement: Open attachments using the provider reference

The attachment tools SHALL return reusable references and use them to resolve supported attachments across forwarding layers or group storage.

#### Scenario: A forwarded node contains another forward

- **WHEN** a forwarded page identifies a nested forward or an attachment
- **THEN** it SHALL return the corresponding reference for the existing listing or media tool
- **AND** the account, conversation, nesting and provider origin SHALL be checked when the reference is used

#### Scenario: A group message or directory result supplies a file ID

- **WHEN** the caller opens that group file
- **THEN** the source SHALL request a usable download for that group and ID without requiring another directory query

#### Scenario: An eligible long screenshot is opened

- **WHEN** the requested image is tall enough to require slicing
- **THEN** the result SHALL include the original path and ordered readable part paths
- **AND** the legacy request for one numbered part SHALL remain supported
