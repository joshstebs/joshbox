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
pnpm gpu:preflight # read-only checks for an explicitly selected stopped VM
pnpm gpu:up        # verifies the STOP cap, starts the VM, creates scoped NAT if needed
pnpm gpu:down      # stops the VM, waits for TERMINATED, deletes only the NAT
pnpm gpu:status    # shows state and the current idle cost
pnpm gpu:snapshot  # one-off disk snapshot (billed; delete it yourself later)
```

Preflight and startup require the verified project, zone, and VM name.
The NAT checks also require the verified router, NAT name, and subnet.

```text
GCP_INSTANCE_PROJECT  GCP_INSTANCE_ZONE  GCP_INSTANCE_NAME
GCP_NAT_ROUTER        GCP_NAT_NAME       GCP_NAT_SUBNET
GCP_DISK_GB           GCP_DISK_USD_PER_GB_MONTH
```

`down` deletes the NAT only when it can confirm **both** facts: the instance is
TERMINATED, and no other VM in the region is running. A failed listing counts as
"could not confirm" and keeps the NAT. The router is never deleted — it is not
billed while idle, and this script only knows the one NAT name it manages.

`up` starts the VM **before** creating NAT. If the zone is out of L4 capacity
(`ZONE_RESOURCE_POOL_EXHAUSTED`), nothing is started and no NAT is created, so a
stockout cannot leave billable resources behind. It reports the stockout plainly
instead of a raw gcloud stack. It also refuses to start unless a recurring
Compute Engine STOP limit is configured (see below).

## Spend safeguards, and what they do not cover

Starting the VM with `gcloud compute instances start` — as the recovery runbook
does — **bypasses the Studio's Start check entirely**. Once that happens, only
two things can end the bill:

1. **Compute Engine's recurring STOP policy** (`--max-run-duration` plus
   `--instance-termination-action=STOP`). This is the independent safeguard: it
   is enforced by the hypervisor even when Vercel, the VM guest or the browser
   is unavailable. Both `gpu:up` and the Studio's Start button refuse to proceed
   without it.
2. **Studio's idle-stop**, which runs only when the app polls
   `GET /api/instances`. No polling, no stop. It also declines to stop while a
   recent unfinished job for that provider exists.

With no cap configured and no app polling, a VM started from `gcloud` bills
until a human stops it. Treat the cap as required, not optional.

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
