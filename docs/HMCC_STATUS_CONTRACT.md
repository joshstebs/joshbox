# JoshBox status for HM Command Center

The JoshBox-side contract is ready for **management-only** review. It requires no HMCC repository or production change. Give this contract to the HMCC Codex release session and use a disposable isolated target for integration.

## Endpoint

`GET /api/ops/v1/status` with `Authorization: Bearer <reader token>`. The JoshBox Worker requires a SHA-256 digest of a separate 32-byte random base64url token and a fixed internal owner ID. HMCC keeps the original token in its secret store. Protect this path with a dedicated Cloudflare Access service policy. Use that service's credentials at the Access edge as appropriate. The app reader token grants only this endpoint. Its absence disables the endpoint. Access denial stays a transport error.

Responses carry `Cache-Control: private, no-store`. Success is HTTP 200 with `version: 1`, `service: "joshbox"`, health, UTC observation time, USD, and these fields:

| Field | Meaning |
| --- | --- |
| `providers[]` | Provider key, observed state/time, native STOP policy, provider shutdown time when known, running cost estimate, and independent operator stop availability. A missing timestamp means the state was not independently observed. |
| `providers[].actualUsd` | Null until there is an authenticated invoice reconciliation feed. A runtime estimate is not posted as an actual charge. |
| `queue[]` | Up to three owned unfinished job IDs, provider, phase, and update timestamp. `progress` contains validated active-node step and total from the authenticated wrapper when available. No prompt, log, image or media URL is returned. |
| `storage` | Metered R2 reservation counters and caps. These are cumulative usage controls. Null means unavailable. |
| `blockers[]` | Readable stable reason codes for missing authorization, unverified provider state or private media budget. |

An invalid token returns 401. Unconfigured integration returns 404. Job store failure returns 503 and degraded health. Wrapper/provider failures keep nullable fields and blocker codes. Consumers should mark observations stale after two minutes and use bounded polling, such as once per minute. Do not retry rapidly on 401 or 404.

No action, credential, remote shell, raw data access, or provisioning endpoint is exposed by this integration. Use the provider console or the independent script in [GPU operations](GPU_ORCHESTRATION.md) for emergency stop. Keep HMCC's current management-only release and its approvals independent.
