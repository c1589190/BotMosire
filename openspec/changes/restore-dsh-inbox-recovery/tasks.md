## 1. Restore scoped recovery

- [x] 1.1 Implement and test the DSH Inbox error hook, durable pause, original batch reconciliation and owner status/resume entry points.
- [x] 1.2 Document controls and list the BM extension API and Xvfb/OneBot pilots under uncertain feature plans.
- [x] 1.3 Run local automated tests and real DSH Web with synthetic provider failures; document the verified outcomes.

## Local verification

- `npm test` passed all 18 tests, including a scoped retry, repeat refusal, foreign input and an ambiguous request surface.
- An isolated DSH Web `0.2.2-rc.5` instance used the native DeepSeek provider against a loopback synthetic endpoint and handled private messages from a loopback OneBot peer. The first refusal produced one replacement and a successful retry whose model payload omitted the original text. The journal and QQ batch search still returned the original message.
- A second matching refusal stopped the request and paused delivery. The source collected a new message while paused. The pause survived restarting both BotMosire and DSH. The restored DSH session called `inbox_delivery` and processed the waiting message once. A separate pause was cleared through the CLI.
- An unrelated 400 and a manually submitted message retained native DSH failure handling. No real model credentials or QQ account were used.
