# JoshBox on Cloudflare Workers

Production cutover is complete. Use [the operational acceptance runbook](JOSHBOX_OPERATIONAL_ACCEPTANCE.md) for the current release, configuration and rollback gates. The migration notes below describe the original cutover and isolated deployment procedure.

JoshBox Studio builds as a Cloudflare Worker using the pinned Vinext and Vite
dependencies. ComfyUI and the FastAPI wrapper stay on the existing GPU VM.
Keep the existing Access owner policy and preserve job and gallery ownership.
Start staging with auth only. Leave the production D1, Blob and GPU credentials
out of that initial deployment. Treat production traffic and media migration as
separate release steps, gated on the usage checks below.

## Verify the Worker before routing traffic

The default Worker entry point runs in auth-only mode. It rejects API calls
before forwarding them to Vinext, even if live secrets are attached. A separate
metered integration needs explicit opt-in and both private bindings.
The signed-in page and static Studio assets can be tested independently of any
D1, Blob, R2, or GPU runtime traffic. The PR workflow builds, dry-runs, and
smoke-tests the packaged Worker and metered media bindings locally without
Cloudflare credentials.

1. Install with `pnpm install --frozen-lockfile`, then run `pnpm run build:cloudflare`
   and `pnpm run dev:cloudflare`. Unsigned calls to private APIs must return 401.
2. Use the generated `dist/server/wrangler.json` for deployment. Preview URLs and
   workers.dev are disabled. For a staged test, create an owner-only Access
   application for a staging hostname before adding the Worker custom domain.
   Use that application's audience and the staging URL for the staged Worker.
3. Provision the Access settings first. Keep the existing owner ID for gallery
   and job ownership. Bind data, media and GPU credentials only to the
   environment approved for each integration check. Never publish credentials
   in config, CLI output, or Git.

| Purpose | Runtime settings |
| --- | --- |
| Access | `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `JOSHBOX_OWNER_EMAIL`, `JOSHBOX_OWNER_ID`, `JOSHBOX_PUBLIC_URL` |
| D1 service | `DATA_SERVICE_URL`, `DATA_SERVICE_TOKEN` |
| Private media integration | Private R2 `MEDIA_BUCKET`, private D1 `MEDIA_BUDGET`, `JOSHBOX_RUNTIME_MODE=metered` |
| GCP render connection | `VIDEO_PROXY_GCP_URL=https://gcp-gpu.syllabiq.ca` and the exact existing wrapper bearer as `VIDEO_PROXY_GCP_TOKEN` |
| Optional Vast or legacy provider | Existing provider-specific URL and token pairs |

4. Verify signed-in and signed-out behavior. Complete the usage checks below
   before testing a short GCP render and one ranged playback on Android.
5. After those checks pass, point `joshbox.syllabiq.ca` to the Worker and switch to the
   existing production Access audience and canonical URL. Save the existing
   Vercel CNAME and Access configuration for rollback. Keep the GPU hostname as
   its own tunnel route.

## Verify storage and request usage before cutover

The project has a free-tier-only budget. Verify account-wide usage and reserve
headroom for other applications before enabling any live media path. Workers
Free allows 100,000 requests per day. D1 Free allows 5 million rows read and
100,000 rows written per day, with 5 GB total storage. R2 Standard includes
10 GB-month, 1 million Class A operations and 10 million Class B operations
per month. R2 can bill beyond those allowances, and the Workers spending limit
does not cover R2. Keep R2 disabled until usage controls can enforce the
project's share, stop before the threshold, and account for retries and
concurrent requests. Keep production off the migration branch until these
controls and account headroom have been verified.

- Verify the gallery loads without video requests. Playback and download should
  request only the chosen video. Verify new renders save to the metered private store, including denial at the
  byte and operation limits and at the per-object retry limit. Size the budget after checking
  account-wide headroom and preserve existing user files.
- For a Cloudflare migration, start with an isolated Standard R2 test bucket
  and one disposable sample once those limits are implemented. Verify the
  write and read counts and ranged playback. Keep legacy Vercel media access
  optional. Do not bulk copy or automatically delete existing gallery items.
- Compare Worker requests, D1 rows read and written, and R2 bytes and operation
  counts before and after an idle gallery and the one-sample test. Confirm the
  signed-out path cannot reach storage. Account-level Workers spending limits
  do not cap R2 or D1. Verify each product separately.
- Reconcile the actual GCP VM, router and subnet against the launcher before
  a live test. The console showed a stopped `joshbox-gcp-central1` in
  `us-central1-a` with a six-hour STOP cap. The VM has no public IP and uses the default VPC and subnet. The current
  launcher defaults to Toronto and expects a maximum of 90 minutes unless
  configured otherwise. Verify whether the Central US subnet and egress can
  be dedicated to JoshBox before using the session NAT commands.
  Verify the intended VM and a short recurring STOP cap before booting.

### Metered media integration

Keep the default configuration auth-only. When R2 activation is authorized
and account headroom is verified, bind a private empty Standard bucket and
initialize a dedicated D1 database using `storage/media-budget.sql`. The
ledger begins disabled. Configure explicit limits within the verified
account-wide headroom before enabling it. Reserve storage bytes and
operations before each request to R2. Storage and R2 operation reservations
are cumulative, including failed writes. Review the ledger before changing
limits or reconciling usage. Do not expose the bucket through any other
binding, public hostname, or write credentials that bypass these controls.

The R2 adapter caps each output at 96 MiB and three lifetime write attempts
per object key. A ranged request reserves two reads. The ledger includes both
D1 row writes for a save attempt in its daily allowance. It does not read Vercel Blob. Gallery entries saved on the other backend are
labelled and do not cause storage requests. New renders are rejected before
GPU submission when the media ledger is closed. Existing saves remain on
Vercel until the legacy playback plan is verified. A pre-existing R2 bucket with data needs a verified opening balance before use.

## Repeat GPU sessions

The Vercel workload identity cannot issue tokens from the Worker. Leave GCP
power control on the Worker unconfigured until a keyless identity for the new
host is provisioned and tested. Use the operator's existing authenticated
Google Cloud CLI for the session for now.

1. Follow [the recovery runbook](GCP_NEXT_BOOT_REPAIR.md) once to install and
   enable both systemd units, pair the two distinct credentials, and configure
   the recurring Compute Engine STOP cap. Keep the checkout, data, wrapper env,
   and root-only tunnel token on retained storage. Avoid rotating credentials
   during normal stop/start cycles.
2. Record the verified existing router, dedicated NAT name and VM subnet once
   as `GCP_NAT_ROUTER`, `GCP_NAT_NAME`, and `GCP_NAT_SUBNET` in the
   operator's local environment. The VM must be private and use a verified
   dedicated subnet profile for managed egress.
3. Set `GCP_INSTANCE_PROJECT`, `GCP_INSTANCE_ZONE`, and `GCP_INSTANCE_NAME`
   to the verified VM. Run `pnpm gpu:preflight` while it is stopped to check the
   shutdown policy and NAT scope without starting compute or creating NAT.
   Use `pnpm gpu:up` for an approved session. It validates the profile before starting,
   requires an active shutdown deadline after boot, and creates only the scoped
   session NAT. Wait for the existing tunnel to register and the wrapper
   capabilities to return ready. No recurring token entry is required.
4. Use `pnpm gpu:down` once jobs are saved. Verify the instance is terminated
   and the scoped NAT is gone. The timed STOP cap stops compute but does not
   remove NAT, so run cleanup even when the cap stopped the VM. Retest one
   complete cold start after NAT cleanup before relying on this procedure.
