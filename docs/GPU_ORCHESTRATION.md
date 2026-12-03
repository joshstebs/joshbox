# JoshBox GPU operations

Work items JB-GPU-20261203-01, JB-HMCC-20261203-02 and JB-QA-20261203-03 extend the release candidate in PR #30. The owner-facing compare panel can select the lowest estimated cost among compatible **running** configured instances. It uses provider state and an authenticated wrapper's expected deployment ID, live workflow and LoRA choices. The estimate uses a common planning window, hourly cost and traffic allowance. A provider with unclear identity, compatibility or complete price is excluded. Marketplace offers still show separately. A listing or quota result cannot guarantee stock.

## Power and spending

- Start is opt-in for an existing, dedicated Google Cloud Spot VM. It requires an owner confirmation, current funding attestation with an expiry, metered R2 and background archival settings, a current price, verified quota, a stopped Vast target when configured, and a native Compute Engine STOP policy. GCP automatic restart and resource schedules must be disabled.
- One D1 write records the fresh hourly quote, checked time, and worst-case reservation before any provider start. It enforces one open managed session across owners and checks cumulative reservations against the approved credit allocation. Exposure is hourly cost for the entire allowed window plus the operator's fixed allowance for maximum traffic and other scoped charges. Missing billing data and quote failures close admission. GCP pricing remains a quote. Provider invoices and credit balances require separate billing access.
- A funded managed boot and manual existing instances use the three-job FIFO queue backed by D1 and the wrapper. All jobs on a funded boot share its maximum runtime and reserved exposure. Unconfirmed submission, archival failure, abandoned jobs and shutdown retries keep their existing conservative recovery rules. The scheduler can stop an unused or drained verified boot and closes an expired ambiguous start only after confirming the same target is terminated. Reservations stay counted against their grant after uncertain outcomes. A differently identified or externally restarted VM remains an operator incident.
- Vast discovery, reuse and owner-confirmed normal stop work through the fixed existing contract. Automated Vast start and marketplace rental require a separate, verified provider-side runtime/financial control and owner authorization. There is no allocation or destroy API in this candidate.
- External console starts and retained disks, snapshots, IPs, NAT, and Vast storage are outside the managed admission budget. Provider billing access is required to reconcile actual amounts. The R2 budget reports cumulative reservations and operations. It does not represent live bucket bytes.

Apply `storage/gpu-sessions.sql` and the one-time `storage/gpu-finance.sql` to the isolated jobs D1 before enabling the start gate. Take a verified backup first. Clear the start authorization to disable new starts while retaining reconciliation for existing sessions. Before rollback, drain and confirm the instance stopped. Disable or restore the isolated Cron Trigger as part of rollback and retain the additive columns, documents, jobs and objects.

### Independent emergency stop

Use a separate operator identity with only read and stop for the exact approved VM/rental. Run from an operator host that can reach the provider even if JoshBox and ComfyUI are down. The command verifies the numeric ID, requests STOP once, then reads provider state until confirmed. It does not delete a VM, rental, router, disk or model.

```sh
python3 scripts/gpu_emergency_stop.py gcp --project "$PROJECT" --zone "$ZONE" --name "$VM" --instance-id "$INSTANCE_ID" --confirm "$INSTANCE_ID"
python3 scripts/gpu_emergency_stop.py vast --instance-id "$INSTANCE_ID" --confirm "$INSTANCE_ID"
```

Set `VAST_API_KEY` through the independent operator's secret store when using the Vast command. If the result is unconfirmed, use the provider console immediately and verify the actual stopped state. Persistent storage can continue to accrue charges. A read-only observation, console access, and an app-down stop rehearsal for the actual target are separate acceptance requirements.

## Model and workflow inventory

Pinned source, size, digest, paths, graph files and custom-node pins are in [the model registry](../vast/model_catalog.json). Sizes below are published pack sizes, not VRAM floors. No provider disk was mounted in the execution environment. All current live installs and runtime estimates are **unverified**.

| Catalog | Checked-in graph and assets | Approximate pack |
| --- | --- | --- |
| MiniMax H3 I2V | Quality and Fast, native video/audio workflow, optional end frame when installed | 42.03 GB |
| Wan 2.2 14B I2V | Quality high/low experts. Fast requires both approved LightX2V expert adapters | 35.58 GB, plus 2.45 GB for Fast adapters |
| Wan 2.2 5B | Bundled quality workflow. No reviewed separate Turbo graph | 18.14 GB |
| LTX-Video 13B | Distilled Fast workflow | 25.48 GB |
| HunyuanVideo 1.5 | CFG-distilled Quality graph | 21.53 GB |
| LTX-2, MMAudio, arbitrary T2V or audio post-processing | No reviewed bundled job path. Remain unavailable | Unknown |

On each existing host, inspect the mounted volumes without downloading, changing receipts or creating workflow files.

```sh
COMFY_DIR=/approved/comfy JOSHBOX_MODEL_ROOT=/approved/models \
  python3 vast/model_setup.py --inventory --verify-hashes
```

The report separates missing, size-only, hash mismatch, hash verified, and installed/linked paths. Hashing reads the complete file. Reconcile the inventory with the authenticated capabilities response and a short real render before promoting a workflow. The wrapper publishes measured single-device VRAM when the ComfyUI response supports it. Current recommendations accept an explicit VRAM requirement. They do not infer an unmeasured per-model VRAM floor.

The operator can register reviewed graphs with several fixed compatible safetensors adapters, such as Wan Fast's two experts. The UI exposes one adjustable adapter slot on compatible graphs. Arbitrary adapter stacking, T2V, checkpoint resumption, cross-provider automatic queue priorities and independently priced auto-rentals remain open. The separate SDXL legacy image API requires its own configured and verified ComfyUI stack and is disabled during managed video orchestration.

## Acceptance and reporting

- Use the [zero-GPU stage](ZERO_GPU_STAGING.md) before any cloud test. Provisioning calls, actual state, credits and prices in this stage are fixtures. Browser tests use Chromium emulation.
- Confirm authenticated physical Android behavior at 360, 390 and 412 pixels and landscape on the intended device. Sign in, select the verified ready GPU and workflow, upload, queue, re-open, then seek and download a private archive after shutdown. Verify the confirmed stop state from the independent control plane.
- Obtain fresh owner authorization for a single existing GCP target, **at most 30 minutes and US$5 total**, including startup, video transfer and incident reserve. Verify actual credits, quote, target, model hashes, owner access and independent shutdown before spending. Use the [operational acceptance and rollback checklist](JOSHBOX_OPERATIONAL_ACCEPTANCE.md). Schedule no Vast session under this plan.
- Keep the production R2 lifecycle and credentials untouched until approval. The current bucket-wide 72-hour rule would also expire kept copies. A 48–72-hour rule scoped only to `temporary/` is required before enabling Keep. With the optional private signing key, same-origin owner requests can obtain a five-minute signed download via `POST /api/media/{job}/{index}?sign`. The returned URL still requires the same owner session and preserves ranged playback and downloads. Existing protected gallery links remain available.

## Security and restore acceptance

- The Studio verifies Access signatures and owner scope. Writes check origin, the GPU gateway uses server-owned fixed HTTPS targets, and the HMCC token grants only read telemetry. Model paths come from the operator registry. Registered and baked LoRAs require safetensors, including Fast-only mode checks. No new inbound webhook is enabled. Validate the deployed Access policy and the wrapper's loopback listener separately.
- The Python wrapper audit reported no known vulnerabilities. The Node production-dependency scan reported one critical registry advisory in the legacy Vercel CLI's `cross-spawn` chain (GHSA-ghv9-86vm-4v8m) and no high advisories. Review and retest the eligible patched dependency under the repository's package-age policy before promoting the legacy path.
- Export the jobs D1 schema and rows and the media budget D1 before applying the session migration. Keep an encrypted manifest of private R2 objects, sizes, and digests under separate access. Restore into disposable D1/R2 bindings with an isolated owner and verify queue recovery, signed download and Keep on fixtures. Preserve the original production bindings and credentials. A production-backup restore has not been exercised in this candidate.

[HMCC status interface](HMCC_STATUS_CONTRACT.md)
