# Zero-GPU site integration: local staging and verification

## Result and scope

The current Cloudflare application can be exercised from its shipped mobile
studio through the **real compiled Worker API handlers**, authenticated multipart
generation, durable D1 receipt, polling/reload, private R2 archival, gallery,
ranged playback/seek and download after the surrogate GPU goes offline.
No inference, model download, GPU rental, VM start, remote database/bucket
creation, cloud deployment, DNS change, production mutation or PR merge is
performed by this test setup.

This is **local staging**, not a verified hosted staging deployment. Miniflare
provides actual local D1/R2 implementations; production Cloudflare Access,
remote persistence, TLS, gateway policies and platform limits still need a
separate isolated hosted acceptance run. The Access JWTs use an ephemeral RSA
key, a test audience and synthetic owner; the application's RS256 verifier,
issuer/audience/expiry checks and owner checks are unchanged. The local gateway
passes its HttpOnly cookie into that verifier, including for native downloads.
This does not prove real Cloudflare sign-in or a physical Android phone.

## Current sources and deployment inspection

Inspected `joshstebs/joshbox` main at `2e96106` (PR #28). The uploaded
`joshbox-main.zip` contains the same 266 tracked files as that commit, with no
differences. ZIP SHA-256:
`a4cfb0e5fa9784a1d1bc83d038a8bbf51e61c58cd28652c53cdc05a1da497033`.
The uploaded Colab report records 8 PASS / 0 FAIL / 0 SKIP, explicitly offline
scope, and dependency conflicts. It is historical evidence, not a new render.
Its embedded UTC timestamp is later than the task's November 28 local date;
the contents and exact ZIP match are the basis for comparison.

Open PRs at inspection: #2 (old bootstrap), #17 (older GCP hardening), #20
(unmerged Vercel transfer changes), #21 (hosting feasibility). All are draft
and reported not mergeable; none was merged or modified here. Current main
already contains subsequent Cloudflare migration and V3 integration. These
tests start from main, without cherry-picking those stale branches.

The Vercel project is `joshbox`; its five most recent deployments returned
BLOCKED, latest for branch `fix/vercel-transfer-budget-20261115`. Live
Cloudflare API inspection confirmed **both** `joshbox.syllabiq.ca` and
`joshbox-staging.syllabiq.ca` target the same `joshbox-studio` production
Worker. No separate `joshbox-studio-staging` Worker existed. Treat the nominal
staging hostname as production until that changes. No writes were sent there.

Private storage on current main is **R2**, not Vercel Blob. This tests the
current R2 pipeline; it does not claim to test a real Vercel Blob store. Reopening
the blocked Vercel application or reintroducing Blob is outside this change.

## Run without cloud services

Use the repository's pinned Node/package manager and dependencies:

```sh
pnpm install --frozen-lockfile
pnpm run build:cloudflare
pnpm exec playwright install chromium
pnpm run test:integration
```

The suite starts its own loopback server, runs the built Worker in Miniflare,
initializes fresh local D1 schemas and a private local R2 bucket, then disposes
them. It does not read `.dev.vars`, copy production credentials or use remote
bindings. All Worker outbound requests go through a closed test dispatcher.
Only synthetic Access certs, test data/GPU contracts and in-memory provider
responses are handled; unknown destinations are refused, never forwarded.
The browser calls real `/api/*` endpoints, with no browser API response stubs.

For an interactive local demo after building:

```sh
pnpm run stage:local
```

Open the printed loopback `/__stage/signin` URL. This local-only gateway issues
a synthetic signed identity; it is never bundled into the application. Select
Fast, choose an image, enter a prompt, acknowledge the adult checkbox and
generate. The mock finishes after about five seconds and always returns the
same sample clip. Choose Vast.ai to try simulated Start/Stop. Stopping it after
archival should leave saved playback/download working. The banner explicitly
labels this local simulation. Ctrl+C stops it; all test state is disposable.

The test MP4 is an original FFmpeg test pattern, H.264/yuv420p, 320x180,
24 fps, exactly 3 seconds and 86,837 bytes, with fast-start metadata. It is not
AI-generated and intentionally does not reflect the requested render settings.
Recreate it with:

```sh
ffmpeg -f lavfi -i testsrc2=size=320x180:rate=24 -t 3 -an -c:v libx264 -pix_fmt yuv420p -movflags +faststart tests/fixtures/zero-gpu/sample.mp4
```

## Verified integration checks

`pnpm run test:integration`: **13/13 passed**, comprising the parent test and
12 named scenarios:

| Check | Verified behavior |
| --- | --- |
| Authentication | Missing, tampered, expired, wrong-audience and wrong-email tokens refused; bare email header refused; cross-origin submission refused |
| Upload/receipt | Actual multipart image reaches authenticated GPU contract with server-selected owner; 202 receipt saved in local D1 |
| Duplicate/concurrent work | Repeated request ID does not resubmit; another active job receives 409; concurrent complete polls copy one output |
| Owner isolation | Another signed subject cannot read the first owner's job or media; storage key is owner scoped and absent from public job response |
| Archive/gallery | Actual MP4 passes through real archive handler into local private R2; SHA-256 of saved bytes matches fixture; gallery persists across browser reload |
| Range/download | Exact 206 byte slice and suffix; 416 for unsatisfiable, reverse, multipart and zero-suffix ranges; download attachment bytes match fixture |
| Offline backend | Saved job, gallery, seek and download work after the surrogate GPU returns offline errors |
| Copy recovery | Injected outage and short transfer never become complete; next good copy saves without another generation |
| Receipt recovery | Lost or malformed acknowledgement records uncertain; polling recovers the accepted job without resubmission |
| Terminal/release | Vanished job, explicit failure and expiry release the active slot; Stop monitoring releases without cancelling remote work |
| Refusal/security | Upstream 401/409/422/503 handled; M3_V1 rejected in Quality by surrogate; real Python LoRA policy regressions remain green; closed private storage budget prevents submission |
| Vast power | Real authenticated instance handlers use synthetic fixed-target provider replies; start/stop/restart simulated; recent work blocks stop |
| GCP power | Real service-account signing/control code with ephemeral fake key; oversized runtime cap blocks start; STAGING blocks repeated start; stale jobs release stop; overdue runtime requests shutdown; provider refusal surfaces |
| Mobile | 360x740, 412x915, 740x360 Chromium touch emulation: real upload, receipt, reload/resume, gallery, play, seek to 2 seconds, offline reload and native browser download; no horizontal overflow or page errors |

The interactive stage defaults to manual GCP controls. A separate automated
check seeds a managed session and verifies that releasing a stuck job restores
Stop for the recorded VM boot. A different boot timestamp blocks Stop.
The automated start price and consent flow still needs provider validation.
Provider replies are deterministic fixtures. Unknown external destinations fail
closed, so the stage makes no live price, capacity, power or rental calls.

## Fixes and regression results

- All authenticated 416 media responses now carry `Cache-Control: private,
  no-store` and `X-Content-Type-Options: nosniff`, including responses exposing
  object length in Content-Range. Successful playback behavior is unchanged.
- Windows GCP script tests restore stub precedence inside Git Bash. Its startup
  prepends `/mingw64/bin`, which previously let real curl.exe shadow the test
  substitute. Stub scripts also explicitly use LF newlines.
- CI runs the local integration suite after building, and retains mobile
  screenshots for seven days. No deploy step was added.

Local regression results:

| Command/check | Result |
| --- | --- |
| Node unit tests | 89 passed, 3 existing Windows-specific skips, 0 failures |
| Python workflow/proxy tests | 43 passed |
| Python GCP readiness/lifecycle | 12 passed after Windows test fix |
| Existing Playwright layout suite | 93 passed, 11 existing viewport-specific skips, 0 failures |
| New built-Worker integration suite | 13 passed, 0 skipped |
| TypeScript | passed |
| ESLint | 0 errors, 1 existing anonymous fixture export warning |
| Cloudflare production build | passed (framework dynamic-import warnings only) |
| Isolated read-only staging config check and deploy dry-run | passed; no bindings/secrets/routes, no remote deploy |
| Fixture probe | valid 3-second H.264 MP4 |

## Hosted staging and production gates

No functional hosted staging URL is delivered. Creating resources inside a
metered account cannot establish an unconditional zero-charge guarantee. The
existing hostname is also attached to production. The local setup and draft
PR are the reviewable no-infrastructure-cost result; the existing read-only
staging configuration was prepared and packaged in a dry run only.

Before remote acceptance: use a separate Worker, distinct Access audience,
separate database/bucket/data service, fixed mock endpoint and independently
verified account cost controls. Never reuse production bindings, provider
credentials, routes or an unprotected preview. Recheck live account settings
before any resource creation. Do not deploy this local Node gateway or its
synthetic login into a public environment. No new production mock switch,
authentication bypass or Fast/Quality policy exception was introduced.

Still needed with real hardware: actual ComfyUI/workflow/model/node readiness,
M3_V1 Fast-only enforcement on installed assets, inference output/frame/audio
correctness, render time and memory, authentic provider IAM/startup/STOP cap
and preemption behavior, and one real GPU result archived through isolated
hosted private storage. Large files near the 96 MiB R2 application ceiling,
remote transfer limits/timeouts and real cloud billing require separate
acceptance. This small fixture does not validate large-file architecture.

## Concise Android acceptance steps

Do not use the current nominal staging hostname for these steps yet: it still
targets production. Once an isolated hosted stage is ready:

1. In Android Chrome, sign in as the owner. Confirm an incognito unsigned
   session cannot fetch a known private media URL and another identity is denied.
2. Upload a small photo, select Fast, enter a prompt and generate once. Reload
   while pending; verify one job resumes and no duplicate is submitted.
3. Wait for Saved to private gallery, reload, play, pause and seek near the end.
   Repeat in landscape and after switching apps briefly.
4. Stop the mock backend, reload the gallery, play/seek again and download the
   MP4. Open the downloaded file from Android Files.
5. Re-enable the mock, trigger the controlled failure/retry scenario, and verify
   the failed attempt releases the form and a saved result survives another reload.

For a USB-connected Android device, the local demo can also be viewed through
Chrome's documented USB port forwarding for localhost:4180. That checks the
physical browser with a synthetic local identity; it is still not hosted Access
or real-GPU acceptance. No public tunnel is required or created here.

Miniflare reference: [Cloudflare local testing](https://developers.cloudflare.com/workers/testing/miniflare/core/standards/).
