# GPU session costs and the `gpu-session` script

## What actually bills

| Resource | When it bills | Approx. |
|---|---|---|
| Public Cloud NAT | Assigned VMs, processed data and external IPs are billed separately | $0.0014 per assigned VM-hour through 32 VMs, $0.045 per GiB processed, and $0.005 per address-hour |
| Boot disk (200 GB pd-balanced) | always, even stopped | ≈ **$22 USD/mo** (Toronto) |
| VM compute (g2-standard-16 spot) | only while running | ≈ **$0.46/h** |
| Snapshots | while they exist | ≈ $0.026/GB-mo |

Use the [Google Cloud pricing table](https://cloud.google.com/vpc/network-pricing#cloud-nat) and project billing records for current rates and actual assigned VM and address counts. At published rates, one Public NAT address retained for 30 days costs $3.60. The other figures below are planning examples from the older Toronto runbook.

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

All GPU commands require the verified project, zone, and VM name.
The NAT checks also require the verified router, NAT name, and subnet.

```text
GCP_INSTANCE_PROJECT  GCP_INSTANCE_ZONE  GCP_INSTANCE_NAME
GCP_NAT_ROUTER        GCP_NAT_NAME       GCP_NAT_SUBNET
GCP_DISK_GB           GCP_DISK_USD_PER_GB_MONTH
GCP_NAT_PUBLIC_IP_COUNT   # optional verified count for idle storage estimates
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
2. **Managed early stop**, which can run after private archival through the opted-in Worker schedule. The legacy maximum-runtime fallback runs when Studio polls and declines to stop while active jobs can still finish.

With no cap configured and no app polling, a VM started from `gcloud` bills
until a human stops it. Treat the cap as required, not optional.

## Why not just delete NAT permanently?

A VM with no external IP has no outbound route without NAT. Starting it with
NAT absent leaves `cloudflared` unable to connect, so JoshBox shows the GPU
offline. The script recreates NAT in about ten seconds on `up`.

## Snapshot policy

A scheduled snapshot policy is deliberately **not** attached: the old
`default-schedule-1` policy produced a fresh 200 GB snapshot daily on a disk
that no longer exists. Use `gpu:snapshot` for a deliberate, single backup and
delete it when it is no longer needed.
