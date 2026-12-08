## ADDED Requirements

### Requirement: Local QQ history and quote resolution

BotMosire SHALL paginate received messages and confirmed outgoing text within one account and conversation, using stable local sequence cursors.

#### Scenario: Resolve a quoted message

- **WHEN** an operator or agent asks for context around a quote from a saved QQ message
- **THEN** BotMosire SHALL resolve the original within the same account and conversation or report it missing

### Requirement: Read QQ media by message locator

BotMosire SHALL resolve images and merged forwards through the OneBot source for the account and conversation recorded on the saved message.

#### Scenario: Open a long image

- **WHEN** a caller views a saved image that exceeds the long-image thresholds
- **THEN** BotMosire SHALL identify the slices and allow each slice to be materialized on demand
