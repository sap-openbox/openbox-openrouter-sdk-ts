# Changelog

## 0.3.0 - 2026-12-30

### Changed (breaking)

- Needs Node 24.10 or later. Node 20 and 22 are no longer supported.
- Core requests go through `@openbox-ai/openbox-sdk-ts`, the first runtime
  dependency of this package.
- An error from Core reads "OpenBox governance request failed: …" with the
  original reason. It used to say "auth failed" for every cause.

### Added

- Agent identity through the base SDK: a DID, an Okta AI agent key or a Keycloak
  workload key.
- Provenance for generation records that OpenRouter publishes late. The new
  attribute `openbox.provenance.source` is `record` or `response`, so a policy can
  tell a full record from what the response alone says.

### Fixed

- A streaming tool no longer runs after a rejected approval, a halt or a failed
  check. The refusal was thrown inside a hook, where the engine ignores it.
- An approval poll with an unknown verdict is still pending. It used to approve
  the call.
- Provenance lookups release their connection when the record is not there yet.
