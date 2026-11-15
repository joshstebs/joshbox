# JoshBox transfer reduction — staged rollout (Nov 15, 2026)

## Evidence and baseline (Oct 16–Nov 15, from owner's Vercel usage audit)

- Fast Origin Transfer: **16.82 GB / 10 GB**, with JoshBox responsible for **16.37 GB**.
- Blob Data Transfer: **8.16 GB / 10 GB**, entirely from `joshbox-private-media`.
- `joshbox` is paused; this PR must **not** unpause, merge, or deploy production.
- Fluid Active CPU / Functions Storage are not the dominant usage drivers.
- These are pre-change measurements, **not** post-change savings.

## Implemented in this branch

1. `/api/media/[id]/[index]` checks signed-in ownership then returns HTTP 302 to a **10-minute object-scoped private GET URL**, not a function-streamed MP4. Range/seek is delegated to Blob CDN. The Blob token never leaves the server. Blob transfer **still counts** when files are downloaded.
2. Studio gallery no longer creates full-size image/video elements for every output. Cards load the selected file only on interaction. Initial job list is **24 jobs**, with Load Older Creations paging. The bandwidth saver checkbox (default ON; stored on device) also avoids mounting the latest video on page load.
3. Hidden tabs no longer continue job-status polling; the existing delay/backoff policy is unchanged and polling resumes when visible.
4. Scheduled 04:00 UTC cleanup code plus owner-controlled Keep flags. **Fail-closed**: a valid `CRON_SECRET` and explicit `JOSHBOX_MEDIA_CLEANUP_ENABLED=true` are BOTH required. This PR does not set either. Retention defaults to 3 days (range 1–30) once separately enabled. Cleanup is limited to old complete-output Blob keys; no input, model, workflow, or preserved item is eligible. Default is **no deletion**.
5. Direct GPU → Blob video upload behind `JOSHBOX_DIRECT_GPU_ARCHIVE=true` (OFF by default). A Vercel-issued private PUT capability is scoped to one path/content type/512 MB and expires after 3 minutes. The existing authenticated GPU wrapper uploads from its local completed MP4, then the site verifies Blob size with HEAD. **The wrapper update must be deployed and tested first; setting this flag without that step may break archival.** Existing video archival is unchanged while OFF.

## Planned but not represented as completed

- Legacy image/comfy archiving (`app/api/jobs/[id]`) still transfers bytes through a Vercel Function.
- Generated static poster/thumbnail assets are **not** yet implemented. Cards use lightweight text posters; full media is available on click. This minimizes transfer with a small visual tradeoff.
- Team-wide 50/70/85% allowance alerts need an authenticated, reliable **project-attributed Vercel usage meter** and delivery channel. No alerting is active; monitor Vercel Usage manually until validated rather than presenting fictional thresholds as operational.
- The 90-minute GCP cap and GPU idle-stop require runtime re-verification at a later authorized startup; this PR makes no cloud setting changes.
- The 302 download parameter and signed-media byte-range playback require real CDN integration tests. Unit/static tests alone cannot establish production behavior.
- No completed live end-to-end render, CDN playback benchmark, billing measurement or GPU deployment is claimed in this PR.

## Safeguarded rollout, requiring separate approvals

1. Review CI, security tests, and preview. **Do not merge or deploy this PR without explicit approval.**
2. Exercise a signed-out media request (401), signed-in wrong-owner request (404), signed-in owner redirect (302), direct Blob response (200/206), seek, MP4 replay after 10-minute expiry, and download behavior. URLs are bearer capabilities; never log them. Confirm CDN byte traffic bypasses Fast Origin Transfer.
3. Deploy matching GPU wrapper only after cloud-change approval. Generate a small MP4 on an already authorized GPU session; first test direct upload with the flag on in a temporary environment. Check SHA/size, gallery and downloads, and pre/post Fast Origin + Blob transfer deltas.
4. Set cleanup secret and enable toggle only after confirming Keep controls, backfill decisions for old outputs, a dry run/backup and rollback plan. Enabling it can delete non-kept outputs older than 72 hours on the **first run**. Keep the toggle OFF otherwise.
5. Add real team usage alerts only after verifying the source and per-project attribution. Independently check Vercel's Usage page at 50%, 70%, 85% and when GPU generation volume increases.

## Costs still possible

- Private Blob data transfer remains billable for genuine media downloads; changing the origin path removes one function hop, not CDN traffic.
- With direct GPU archival OFF, GPU → Vercel Function → Blob still incurs per-finished-video transfer.
- With direct GPU archival ON, uploaded bytes go GPU → Blob directly, but Blob storage/operations and network egress may still be billed.
- GCP stopped VM disk / NAT / snapshot resources (owner audit estimated roughly **$60/month** total) remain unchanged. **No cloud resources were started/stopped.**
- This PR creates no new paid service or paid subscription.
