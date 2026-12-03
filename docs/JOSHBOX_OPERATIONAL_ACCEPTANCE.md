# JoshBox V3 operational acceptance

Production serves `/studio` through Cloudflare Access. The nominal staging hostname
shares the production Worker. Use the disposable [local test stage](ZERO_GPU_STAGING.md)
or an independently provisioned Worker, Access application, D1 and R2 for writes,
failure injection and authenticated browser testing.

## Release and rollback

1. Review the merged-commit candidate in CI, the lockfile audit, and the deployed
   Worker version and traffic split. Save the previous version ID, configuration,
   routes, secret names, Worker schedules and R2 lifecycle rules. Store live
   resource IDs and billing figures in the private operator record.
2. Build with `pnpm install --frozen-lockfile` and `pnpm run build:cloudflare`.
   Dry-run the generated `dist/server/wrangler.json` and the config produced by
   `scripts/prepare-cloudflare-staging.mjs`. A dry run should never create an
   account resource. Repeat in isolated hosted staging before release.
3. Verify the target jobs database and that `drizzle/0002_bounded_video_queue.sql`
   has removed the legacy single-job index. Managed start and stop require
   `storage/gpu-sessions.sql` and the one-time `storage/gpu-finance.sql` in that same jobs database, a fixed VM identity,
   tested provider permissions and the independent Compute Engine STOP deadline.
   Preserve the owner ID, D1 and R2 bindings and existing secret values.
4. Verify both wrapper ingress rules and loopback listeners over an approved
   cold boot. Update the wrapper from the same approved release to advertise
   queued cancellation. Confirm its installed graphs and hashes before showing
   any model as available. Verify workload identity and timing before enabling
   power controls. Retain existing weights, disks and provider rentals.
5. In a metered, isolated Worker, enable `JOSHBOX_BACKGROUND_ARCHIVE=true` and
   a two-minute Cron Trigger (`*/2 * * * *`) after checking ledger and account
   headroom. Confirm no browser is open when the archive arrives. A sweep
   advances at most three outstanding video jobs and never starts a GPU. It
   can stop a verified managed GCP session after the last successful archive
   when same-boot provider credentials are available. A fresh wrapper provides
   SHA-256 and byte length for each output. A sweep can recover a verified
   R2 object after a lost database write without downloading it again. During
   a copy failure the job remains in Saving and blocks normal auto-stop.
   The sweep also checks unused managed boots after five minutes and retries
   ambiguous stop requests with the same request ID. The independent Compute
   Engine STOP deadline covers Worker and tunnel outages. Jobs released or
   failed without a verified archive rely on operator stop or that deadline.
6. Turn on `JOSHBOX_KEEP_MEDIA=true` only after reviewing the live bucket
   lifecycle and obtaining approval for any lifecycle changes. New R2 videos
   use `temporary/`. Set the approved rule on that prefix alone to 172800
   seconds for 48 hours or 259200 for 72 hours. Keep copies a selected clip to
   `kept/` through the normal ledger and leaves the original unchanged.
   A bucket-wide delete rule must be removed first. Legacy keys still play
   while their objects exist. Leave them outside the temporary lifecycle and
   preserve the separate stale multipart upload rule. Track cumulative
   reservations and actual storage separately. Keep can temporarily consume
   storage for both copies.
7. After approval, promote the exact tested Worker and update deploy provenance
   with the Git SHA in its message or tag. Verify owner access and repeat the
   smoke tests. Wait for all active renders and archives to complete before
   switching a live wrapper. For rollback, disable the new trigger, then use
   Cloudflare's version rollback for the previous tested Worker version.
   Roll back wrapper code separately if needed. Preserve D1, R2, job data and
   model storage. Re-check scheduling and lifecycle separately from the Worker
   rollback, and do not restore a bucket-wide delete rule.

## Bounded GCP verification

Use one already-authorized existing VM and the smallest installed, verified
five-second workflow the VM supports. Before start, an independent operator
should record the instance ID, zone, machine and accelerator, existing disk and
IP charges, credit balance and expiry, and a total incremental quote within
US$5 for at most 30 minutes, including startup, transfer and any new storage.
Verify the instance has `maxRunDuration` of at most 1800 seconds,
`instanceTerminationAction=STOP`, and automatic restart disabled. Verify a
separate operator identity can describe and stop that exact instance without
the Worker, tunnel or guest. Do not use production bindings or production data.

1. In the isolated Access-protected stage, start the fixed VM and record the
   provider deadline. Reserve the final five minutes for archive verification
   and stop. Use the single short clip unless prior measured timings leave
   enough time for a second. Exercise the full queue in disposable local staging.
2. Upload disposable inputs. Close the client during receipt handling and
   leave it closed until the cron reports a verified archive and drained queue.
   Reopen to confirm the same job, no duplicate, matching private R2 digest,
   and playable, seekable and downloadable media after provider shutdown.
3. Verify `TERMINATED` from the independent GCP control plane. If normal stop
   is uncertain or verification reaches minute 25, independently issue
   `gcloud compute instances stop "$VM" --project="$PROJECT" --zone="$ZONE"`.
   Confirm state with `gcloud compute instances describe "$VM" --project="$PROJECT" --zone="$ZONE" --format='value(status)'`.
   Record terminal state and residual storage or networking charges separately.

Review the local acceptance evidence before spending. Local simulation covers
browser disconnect, checksum recovery, provider stop retries, and a different
boot being refused. The isolated run establishes actual model timing, cloud
identity, persistent storage, and the provider cap.

## H&M LoRA Factory import

H&M LoRA Factory exposes an owner-scoped artifact record with `id`, `name`,
`version`, `filename`, `bytes`, `sha256`, `baseModelId`, `simulated`, and
`status`. Use its authenticated artifact download. A JoshBox import has an
operator-owned sidecar recording the export ID and version, exact base revision,
JoshBox family, permitted workflow IDs and modes, hash, byte size and permitted
strength range. Where a family needs separate high/low experts, record and
verify both adapters and the graph that pairs them.

- Require a non-simulated, ready export and a matching base model revision,
  architecture and loader. A Wan 14B high-noise adapter is not interchangeable
  with a low-noise, 5B, MiniMax, LTX or Hunyuan adapter.
- Verify SHA-256 and byte size against the authenticated record before moving
  the artifact into ComfyUI. Accept structurally valid `.safetensors` only.
  Import must never deserialize pickle or accept executable install hooks.
- Install into the existing `COMFY_DIR/models/loras/` directory or its
  configured persistent equivalent. Keep a versioned name and preserve previous
  weights. Register the ID, filename, model and modes in the private wrapper
  catalog, then verify the selected graph's loader choices.
- Use the graph's `$lora_name` and `$lora_strength` slots where supported.
  Use only the documented range verified for that adapter within Studio's
  0–2 input bound. Treat Fast accelerators as mode-specific. A graph with a
  fixed acceleration adapter must be validated separately before stacking
  another adapter. Default to unavailable until a short reference render passes.

No automatic import or training service is required for Studio operation.

## Physical Android acceptance

- In Chrome, sign in as the owner, choose Install or Add to Home screen and
  open the installed app into `/studio`. Rotate the phone and open the
  keyboard. Verify the active field, navigation and primary controls remain
  reachable.
- Once the cost and VM checks are approved, start the existing GPU, wait for
  verified readiness, select a supported 5-second MiniMax or Wan preset and
  upload a disposable image. Queue a second clip, close the app, and return.
  Verify genuine progress and private archive creation without the browser.
- While the provider reports stopped, play and seek archived clips with the
  phone online. Check H3 audio, Android's native download, and Keep across the
  configured retention window once approved. Verify a signed-out browser is
  prompted to authenticate before it can fetch a media link.
