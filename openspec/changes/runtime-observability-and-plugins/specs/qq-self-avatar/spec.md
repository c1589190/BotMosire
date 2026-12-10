## ADDED Requirements

### Requirement: Change the selected QQ account avatar

BM SHALL let the owner and Agent submit a local image for the selected account through the existing QQ management entry point.

#### Scenario: The provider runs on another machine

- **WHEN** an image is submitted to `set_qq_avatar`
- **THEN** the provider SHALL receive the image content and BM SHALL store the operation result and image digest
- **AND** the same operation ID SHALL avoid redispatching the update
