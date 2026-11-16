# JoshBox host decision & Cloudflare preflight — 2026-11-16

**State: READ-ONLY FEASIBILITY; NO MIGRATION APPROVED OR PERFORMED.** User's clarified usage: usually 5–15 second low-resolution (approximately 420p/780p) clips of about 5–10 MB each, infrequent generation, and **72-hour automatic retention is acceptable for new completed videos**. Users download liked clips to their own devices. This does not authorize deleting any pre-existing video library or activating billing/storage services. Keep Vercel paused and avoid changes to production DNS, R2 subscriptions, cloud spend, Cloudflare Access, D1 data, and GPU resources. This plan is independent from draft PR #20 (Vercel bandwidth fixes).

## Verified implementation / account findings

- Main branch runs native Next.js 16 (`package.json`, `next.config.ts`, `vercel.json`), but still has `vinext`, `@cloudflare/vite-plugin`, `wrangler`, and old `vite.config.ts` generated for ChatGPT Sites rather than an independent Cloudflare Worker.
- `app/chatgpt-auth.ts` verifies a Cloudflare Access JWT through `lib/access-auth.mts`; port can preserve identity policy *if* the Access app and identity subject mapping are preserved and tested.
- `db/index.ts` uses `drizzle-orm/sqlite-proxy` into a protected `joshbox-data` Worker. An independent Worker could instead use a D1 binding and `drizzle-orm/d1`, but only after proving rows, migrations, and owner mappings are intact.
- Main branch still streams MP4 from GPU -> Vercel Function -> Vercel Blob and Blob -> Function -> browser. PR #20 mitigates this in Vercel; its draft changes should be reviewed separately and may be adapted in Cloudflare.
- `lib/cloud-gpu.ts` uses Vercel OIDC-based workload identity for Google Cloud start/stop when no service-account JSON is configured. **Vercel OIDC will not appear on a Cloudflare Worker or Oracle.** Disable GCP controls until a separately authorized, least-privilege replacement is tested; never silently replace keyless auth with a copied cloud key.
- Live connected Cloudflare account: `joshbox-data` Worker and `joshbox-vercel` D1 exist; R2 listing returns 403 code 10042 `Please enable R2 through the Cloudflare Dashboard`. The earlier ChatGPT Sites R2 bucket is not established to be inside this personal account. Enabling R2 is a new subscription consent step and **is not done**.
- `joshbox.syllabiq.ca` currently points to a Vercel DNS target through a Cloudflare-proxied CNAME, not a JoshBox Worker.
- Oracle `arm-free-1` was previously reported running SportsPulse and Fantasy Command Center. Current instance free-tier usage, CPU, memory, volume, disks, and public health are **not verified here**. Oracle A1 cannot replace a GPU for ComfyUI rendering.

## Recommendation

**Preferred for this private, occasionally used AI video studio:** independently deployed Cloudflare Worker serving the UI/API + D1 for job metadata + **private R2 Standard** for media; authenticated, direct GPU->R2 multipart uploads for large MP4; owner-scoped GET/Range playback. Keep GCP/Vast.ai as the GPU render providers only. Do not run video inference inside Workers.

**Alternative:** Oracle ARM VM for the Next.js UI/API with a reverse proxy and isolated service/container, Cloudflare DNS/Access/Tunnel, and R2 for durable media. Avoid placing the **only** copy of videos on the VM's block disk. This route has more patching, backup, uptime, capacity and credential work, even if eligible compute is free.

**Not recommended:** running entire 512 MB video upload/download stream through a general-purpose Worker or Oracle API proxy without a range-aware streaming and cost design; making videos public; moving GCP/Vast model weights into R2; enabling new subscriptions before bill impact review.

## Agreed low-usage retention design (2026-11-16)

- **Default: 72 hours, not permanent** for *newly generated videos only*, with a clearly shown “expires in 3 days; download now to keep it” message and a normal Download action. The user is comfortable with 48–72 hours; 72 hours is the safer default. The device download remains theirs, unaffected by cloud expiration.
- **Use a dedicated private R2 bucket or a clearly isolated `video-outputs/` object prefix** for temporary completed videos, with a Cloudflare R2 **3-day lifecycle expiration** rule applied only there. Do not apply a broad delete rule to source images, model weights, workflows, saved metadata, or unrelated R2 objects.
- Cloudflare documents that lifecycle deletion usually occurs *within 24 hours after* the expiry timestamp (not exact at 72h). In the app, disable playback/download after the expiry time even if R2 removal is still processing; warn users ahead of time and don't claim precise deletion timing.
- Job metadata in D1 should mark expired videos unavailable and remove or expire references separately, without deleting job history unnecessarily. Do not expose broken gallery links after expiry.
- Default **no indefinite cloud copies**. A downloaded video is kept on the user's device. Optional permanent cloud retention can be postponed; avoid complex “Keep” controls unless requested.
- Existing Vercel Blob videos and any legacy R2 library **must be inventoried and explicitly approved for deletion or migration separately**. The 72-hour plan is not retroactive.
- **Cost sizing:** at 10 MB per clip, 10 newly generated videos per day × 3 days ≈ 300 MB temporary storage; 50/day ≈ 1.5 GB; 100/day ≈ 3 GB. At 5 MB/clip these totals halve. This does not include input images, metadata or other projects sharing the R2 allowance.
- Even with infrequent small video files, Workers Free 10ms CPU/request and Auth + Next.js compatibility still need testing; storage size does not prove Workers Free viability.

Cloudflare lifecycle reference: https://developers.cloudflare.com/r2/buckets/object-lifecycles/

## Cost estimate / key accounting distinction

Official prices as of 2026-11-16 (USD, not CAD):
- Workers Free: 100,000 requests/day shared, **10 ms CPU per invocation**; runtime constraint may prevent a full Vinext app from operating reliably. Workers Paid: starting at **$5/month**, 10 million requests and 30 million CPU-ms included, extra usage metered. No data egress charges for normal Workers traffic.
- R2 **Standard**: 10 GB-month of **average stored size**, 1M Class A operations and 10M Class B operations per month free; beyond free: $0.015/GB-month, $4.50 per million A, $0.36 per million B; egress $0.00. R2 Infrequent Access is *not* advised for frequently revisited video; its free storage allowance doesn't apply and retrieval fees can apply.
- D1 Free: 5 million rows read/day, 100,000 rows written/day, 5 GB stored; Free daily limits now enforced, so extreme queries may return errors rather than bill. Existing JoshBox D1 is small but size/rows not independently audited.
- Example *average stored size* of 5 GB -> R2 $0; 20 GB -> ~$0.15; 50 GB -> ~$0.60; 100 GB -> ~$1.35 per month. Add $0 (Free Workers) or $5 (Paid), plus any other usage/overages. **Historical Vercel 8.16 GB Blob Data Transfer is downloaded bytes, NOT evidence of 8.16 GB of stored files**. Current Blob GB stored/count unknown. Run `node scripts/estimate-joshbox-hosting.mjs 20` or add `--paid` for illustrative scenarios.
- OCI Always Free official 2026 eligibility: up to 1,500 A1 OCPU-hours and 9,000 GB-hours/month (equivalent to 2 OCPUs and 12 GB RAM) shared across ARM instances, 200 GB total boot+block volume, 10 TB monthly outbound transfer; in-home-region only. Existing entitlement and VM allocation must be verified before quoting incremental $0. Idle instance reclamation can affect reliability. These are **not additional** resources granted by installing JoshBox.
- GPU runtime, GCP/Vast.ai hourly charges, GPU disk and snapshot storage are **not** included in either hosting estimate.

References:
- https://developers.cloudflare.com/workers/platform/pricing/
- https://developers.cloudflare.com/workers/platform/limits/
- https://developers.cloudflare.com/r2/pricing/
- https://developers.cloudflare.com/r2/get-started/
- https://developers.cloudflare.com/r2/objects/upload-objects/
- https://developers.cloudflare.com/r2/api/s3/presigned-urls/
- https://developers.cloudflare.com/d1/platform/pricing/
- https://developers.cloudflare.com/workers/framework-guides/web-apps/nextjs/
- https://developers.cloudflare.com/billing/manage/spend-management/
- https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm

## Cloudflare standalone port gates: complete in order

1. **No charge:** inspect current files, documented routes and feature flags; verify live D1 row counts/size without printing user data; inventory private Vercel Blob storage and (if accessible) ChatGPT Sites R2. Establish exact stored GB, object count and seven-day request rate. Record byte totals for 2–3 representative completed MP4s, not just GPU file sizes.
2. **No charge:** make a separate experimental `vinext` build and `wrangler deploy --dry-run` configuration. Do not reuse `.openai/hosting.json` placeholders, `sites` plugin, or mock auth in a public Worker. No live deployment and no DNS switch. Verify CPU limit, bundle size, bindings, and zero secret exposure.
3. **User decision required:** enable R2 subscription in personal Cloudflare account. Keep R2 **private**. Set up one test bucket only. No data copying until the bill, owner authentication and limits are reviewed.
4. Implement a storage adapter so records remain compatible: `R2_STORAGE` implementation using D1+R2 Worker binding versus `VERCEL_BLOB`; no unfounded path rewrites or silent client storage fallback. First preserve existing job IDs, `media.key` and owner semantics (or generate a proven mapping and migration report).
5. Implement authenticated owner-scoped media delivery with correct partial ranges (206), `Content-Range`, `HEAD`, `416`, and Content-Disposition. Generate short-lived S3 GET links as an optional direct route when safe. **Never publish the bucket** or embed long-lived read credentials in browser code.
6. GPU files may reach 512 MB. Free/Pro zone Worker request bodies cap at 100 MB. **Use GPU -> private R2 directly via S3 multipart upload** with scoped credentials or short-lived multipart upload capabilities, independent of Worker request body limit. Confirm upload idempotency, size/ETag/hash, completion/rollback, timeout recovery, and no leaked S3 credentials.
7. Preserve CF Access allowlist; validate JWT issuer/audience + owner, signed-out 401, wrong-owner 404, cross-site request rejection, and no exposure of direct R2 links beyond expiry.
8. Rework Vercel-OIDC-only GCP start/stop auth with an approved GCP identity model, or leave controls unconfigured and use manual starts with current protected wrapper. Confirm independent GPU auto-shutdown (not merely a UI status-request opportunistic shutdown).
9. Keep old Vercel deployment paused and old Blob store intact. Run one **consented low-cost** GPU render (or replay a safely staged sample clip), verify gallery seek/download on Android, restart recovery, and compare actual CPU and bytes. No automatic cutover.
10. Only after signed-off test report: back up D1, inventory/copy only user-authorized media, verify object count/sizes/hash before/after, then plan reversible DNS cutover. Never delete old Blob objects until a post-cutover retention period and explicit approval.

## Prevent surprise bills and account-wide outages

- Start Workers Free **only if** real Vinext performance stays within the 10 ms per-request CPU cap. Upgrade to $5 Workers Paid **only with explicit approval** if needed. Set Workers usage spending limit and separate account-wide budget alerts; these do not bound R2.
- For R2, after the user's opt-in, monitor actual **average storage GB-month, object size, Class A/B requests and monthly bill**. No hard R2 spending cap is currently provided by Workers spend limits. App-side new-upload ceiling (e.g., 8 GB total managed objects until approved), retention configuration and account-wide budget alerts provide additional guardrails; this is not a billing guarantee.
- **Approved intent:** retain *future* generated videos for 72 hours and then expire them; don't delete any existing videos yet. Enable a prefix-scoped lifecycle rule only when the new R2 bucket, live preview/expiration UX, backups and destination are checked and the user separately approves activation. Never perform a retroactive deletion as an implicit migration step. Separate temporary input files from permanent workflows and model assets.
- Use a lightweight gallery and low-resolution posters; never eagerly download full MP4 metadata for every gallery card. Stop polling when tab hidden, resume on visibility change.
- Treat Cloudflare account shared quotas like Vercel's team quotas. Other H&M apps can consume Workers requests, D1 or R2 allowances and are affected by account-level block settings.
- Run per-host quota and budget checks before additional ports. A green build is not a release authorization.

## Oracle fallback gates

- Verify actual VM resources, `free -h`, `df -h`, `uptime`, per-service memory/CPU, existing ports and 7-day load. Do not presume capacity on `arm-free-1`.
- Preserve SportsPulse/Fantasy Command Center; assign isolated user/container, CPU/memory caps, backups, restart policies and observability. Patch, firewall, tunnel, TLS, and restore drills are operator responsibilities.
- Prefer R2 for JoshBox media on either host, so failure/reprovision of the Oracle VM doesn't lose all saved clips. If using Oracle block volume exclusively, take encrypted offline backups and include shared volume consumption in cost audit.
- Cloudflare DNS/Access can front Oracle securely; do not allow direct unauthenticated administrative access. GPU stays on GCP/Vast.ai.

## What this PR does not do

It does not enable R2, create resources, move media, access secrets, start any GPU, touch DNS, deploy Workers/Oracle, change paid plans, merge PR #20, or guarantee $0 billing. This PR adds a decision record and an offline illustrative estimator only.
