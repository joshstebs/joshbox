# GPU session costs and the `gpu-session` script

## What actually bills

| Resource | When it bills | Approx. |
|---|---|---|
| Cloud NAT gateway | **always**, while it exists | $0.044/h ≈ **$32 USD/mo** |
| Boot disk (200 GB pd-balanced) | always, even stopped | ≈ **$22 USD/mo** (Toronto) |
| VM compute (g2-standard-16 spot) | only while running | ≈ **$0.46/h** |
| Snapshots | while they exist | ≈ $0.026/GB-mo |

The Cloudflare tunnel software is free. It needs outbound internet, which this
private VM only gets through Cloud NAT — so NAT is required **while the box
runs**, not while it is stopped. That is the saving this script captures.

## Usage

```bash
pnpm gpu:up        # creates NAT if missing, starts the VM, waits for RUNNING
pnpm gpu:down      # stops the VM, waits for TERMINATED, deletes NAT + router
pnpm gpu:status    # shows state and the current idle cost
pnpm gpu:snapshot  # one-off disk snapshot (billed; delete it yourself later)
```

Defaults match the current deployment; override with environment variables:

```text
GCP_INSTANCE_PROJECT  GCP_INSTANCE_ZONE  GCP_INSTANCE_NAME
GCP_NAT_ROUTER        GCP_NAT_NAME       GCP_NAT_NETWORK
GCP_DISK_GB           GCP_DISK_USD_PER_GB_MONTH
```

`down` refuses to delete NAT while another VM in the same region is not
TERMINATED, so a second box is never cut off by mistake.

`up` starts the VM **before** creating NAT. If the zone is out of L4 capacity
(`ZONE_RESOURCE_POOL_EXHAUSTED`), nothing is started and no NAT is created, so a
stockout cannot leave billable resources behind. It reports the stockout plainly
instead of a raw gcloud stack.

## Why not just delete NAT permanently?

A VM with no external IP has no outbound route without NAT. Starting it with
NAT absent leaves `cloudflared` unable to connect, so JoshBox shows the GPU
offline. The script recreates NAT in about ten seconds on `up`.

## Cheaper alternative, not enabled

Replacing NAT with a static external IP costs roughly $7 USD/mo while stopped
(plus ~$4 when running) instead of $32, but it opens an inbound path to the VM
and requires TLS termination plus firewall restrictions. That trade was not
taken; it remains available if the cost matters more than the exposure.

## Snapshot policy

A scheduled snapshot policy is deliberately **not** attached: the old
`default-schedule-1` policy produced a fresh 200 GB snapshot daily on a disk
that no longer exists. Use `gpu:snapshot` for a deliberate, single backup and
delete it when it is no longer needed.
