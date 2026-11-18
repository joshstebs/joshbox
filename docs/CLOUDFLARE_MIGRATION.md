# JoshBox on Cloudflare Workers

JoshBox Studio builds as a Cloudflare Worker using the pinned Vinext and Vite
dependencies. ComfyUI and the FastAPI wrapper stay on the existing GPU VM.
Keep the existing Access owner policy, D1 data service, and private Blob store
for the first cutover so existing jobs, characters, and media remain readable.
Move media to private R2 separately after verifying playback and retention.

## Verify the Worker before routing traffic

1. Install with `pnpm install --frozen-lockfile`, then run `pnpm run build:cloudflare`
   and `pnpm run dev:cloudflare`. Unsigned calls to private APIs must return 401.
2. Use the generated `dist/server/wrangler.json` for deployment. Preview URLs and
   workers.dev are disabled. For a staged test, create an owner-only Access
   application for a staging hostname before adding the Worker custom domain.
   Use that application's audience and the staging URL for the staged Worker.
3. Provision these server-side values from their existing protected sources.
   Keep the existing owner ID for gallery and job ownership. Never publish
   credentials in config, CLI output, or Git.

| Purpose | Runtime settings |
| --- | --- |
| Access | `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `JOSHBOX_OWNER_EMAIL`, `JOSHBOX_OWNER_ID`, `JOSHBOX_PUBLIC_URL` |
| D1 service | `DATA_SERVICE_URL`, `DATA_SERVICE_TOKEN` |
| Legacy and new media during initial cutover | `BLOB_READ_WRITE_TOKEN` |
| GCP render connection | `VIDEO_PROXY_GCP_URL=https://gcp-gpu.syllabiq.ca` and the exact existing wrapper bearer as `VIDEO_PROXY_GCP_TOKEN` |
| Optional Vast or legacy provider | Existing provider-specific URL and token pairs |

4. Verify signed-in and signed-out behavior, existing gallery and a ranged video
   request on Android. Verify the GCP provider through the Worker with a short
   render and download during an authorized session.
5. After these pass, point `joshbox.syllabiq.ca` to the Worker and switch to the
   existing production Access audience and canonical URL. Save the existing
   Vercel CNAME and Access configuration for rollback. Keep the GPU hostname as
   its own tunnel route.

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
3. Use `pnpm gpu:up` for a session. It validates the profile before starting,
   requires an active shutdown deadline after boot, and creates only the scoped
   session NAT. Wait for the existing tunnel to register and the wrapper
   capabilities to return ready. No recurring token entry is required.
4. Use `pnpm gpu:down` once jobs are saved. Verify the instance is terminated
   and the scoped NAT is gone. The timed STOP cap stops compute but does not
   remove NAT, so run cleanup even when the cap stopped the VM. Retest one
   complete cold start after NAT cleanup before relying on this procedure.
