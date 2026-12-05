> **Current hosting (2026-11-20):** JoshBox's production hostname `https://joshbox.syllabiq.ca` now routes to the protected Cloudflare `joshbox-studio` Worker, with D1 and private R2 storage. The `cloudflare/joshbox-migration` code was squash-merged in PR #22. Automatic Vercel deployments are disabled on `main`. The Vast.ai upstream is configured at `https://gpu.syllabiq.ca`, but Cloudflare showed **zero tunnel connectors** at the last live check; no GPU render was performed and an authenticated end-to-end browser test remains open. On an already running Vast.ai instance, use `bash scripts/vast-connect-check.sh` to start/verify only the existing tunnel after confirming local wrapper health. It does not start or rent a GPU, download models, or generate media. The original Vercel domain remains attached to the old project for rollback, but production DNS is on Cloudflare.

# JoshBox — private AI video studio

See [JoshBox V3 deployment, presets, and verification](docs/JOSHBOX_V3.md).

The primary UI is now a dark, responsive single page written in vanilla HTML and JavaScript with Tailwind CSS via CDN. It is served at `/studio.html` on the existing private ChatGPT Site. The root redirects there after sign-in. The existing Sites server, D1 records, private R2 gallery, and authenticated media routes remain in place; the daily UI has no ComfyUI node graph.

## Current state

The recovered hosted version had a real interface and a generic ComfyUI adapter, but no production GPU URL, access token, checkpoint, or workflow settings. GitHub initially contained only a README. This revision adds the vanilla dashboard, an authenticated FastAPI proxy, SSE progress, and the Ubuntu startup script. It does not start a Vast rental, install models, or claim that unconfigured presets are installed.

The native MiniMax H3 setup is preserved. New model quick picks are draft settings until corresponding, verified API workflow files are configured on the GPU.

## Dashboard

- Starting-image upload, drag/drop, and private-gallery selection.
- Positive prompt, collapsible negative prompt, and local context-sensitive suggestions. Suggestions change the prompt only when tapped; no additional model provider is involved.
- 16:9 (1024×576), 9:16 (576×1024), and 1:1 (768×768) presets; approximate 5/10/15-second picks; numeric/range controls for frames, FPS, steps, motion bucket, and motion scale.
- Seed input and randomization; Fast/Quality and Boost. Boost selects the configured Fast workflow for the selected model. No automatic model downloads or speculative speed claims.
- Quick picks: MiniMax H3, Wan 2.2 14B 4-step I2V, Wan 2.2 14B quality, Wan 2.2 5B TI2V, LTX 2.3 I2V, and HunyuanVideo 1.5. Selecting one loads a draft, not an installation.
- POST `/api/generate` with multipart image and JSON settings. The Site returns a short-lived JSON job receipt, then the mobile UI polls `/api/video/jobs/:id` for real status, active node, and sampling steps. The Site no longer holds the browser request open for the entire GPU render. An older SSE response remains supported by the browser only for compatibility. The percentage is per node, not an invented overall-workflow estimate.
- Video player, native controls, loop, fullscreen, MP4 download, collapsible execution log, and a private gallery.
- Extend Video decodes the saved video's final presentation frame in the browser, previews it as the starting image, and generates a separate next clip. Automatic stitching, motion-context extension, and audio continuation are not implemented.
- Generation, Boost, and model-dependent controls fail closed when their proxy/workflow mappings are unavailable.

## Deployment and timeout incident, November 2026

The Vercel project is configured as the **Next.js** framework, but this source uses `vinext`, Vite and Cloudflare Workers/ChatGPT Sites bindings for identity, D1 and R2. A successful `vinext build` creates `dist/server/wrangler.json`, not the `.next/routes-manifest.json` file expected by Vercel's Next.js adapter. Do **not** create a fake routes manifest or publish the static `dist/client` directory as a complete Vercel deployment: that would break private API/auth/gallery functions.

Vercel's older production deployment recorded 30 runtime timeouts at 300 seconds (23 affected users, routes `/api/generate` and `/fastapi`, October 26–November 2, 2026). The updated Site code avoids a 300-second browser/backend SSE tunnel, acknowledges submitted jobs promptly and polls durable IDs. This change is **not yet deployed or verified on a real GPU**. See [incident and deployment contract](docs/BUILD_AND_TIMEOUT_INCIDENT.md) before merging.

## Backend path

`Private browser → Sites /api/generate → authenticated HTTPS FastAPI :8080 → local ComfyUI :8188`

The Site supplies the signed-in owner ID; the proxy token never enters browser code. The proxy uses SQLite receipts and one active job per owner. A repeated request UUID returns the existing job instead of rendering twice. It connects to the ComfyUI websocket before submitting, then confirms completion through history. Network-ambiguous jobs are reconciled without automatic resubmission.

Completed MP4s are first copied into the wrapper's persistent data directory. The Site copies them into private R2 before exposing a saved gallery entry. Keep JoshBox open, or reopen it, before stopping the GPU. There is no unattended Site archive collector. Each video is capped at 512 MB; D1/R2 archive routes are scoped to the signed-in owner. Existing saved legacy images and videos remain available in the gallery.

## Set up on the existing Vast Ubuntu instance

This setup requires a manually started instance. Run it only when ready to incur the existing GPU rental cost. No account or rental control is included in the app or script. For phone use, prefer the one-command mobile bootstrap below instead of running the individual install/download steps by hand.

1. Keep the existing ComfyUI installation and model files. Do not replace or update them as part of installing the wrapper.
2. Place this repository at `/workspace/joshbox`. Create an isolated Python environment for the wrapper:

```bash
python3 -m venv /workspace/joshbox/.venv
/workspace/joshbox/.venv/bin/python -m pip install -r /workspace/joshbox/vast/requirements.lock
```

3. Configure the runtime values from `vast/proxy.env.example` using private environment settings. Set a random `VIDEO_PROXY_TOKEN` of at least 32 characters, keep it out of shell history/source, and use the same token as a protected Site runtime secret. `COMFY_PYTHON` must be the Python environment that already runs the installed ComfyUI. Set `APP_PYTHON=/workspace/joshbox/.venv/bin/python`.
4. Configure `WORKFLOW_MINIMAX_QUALITY_PATH` to a verified API-format workflow export. An existing `WORKFLOW_QUALITY_PATH` is also accepted for MiniMax. Fast uses a separate verified `WORKFLOW_MINIMAX_FAST_PATH` (or legacy `WORKFLOW_FAST_PATH`). The Fast graph must already contain the correct acceleration model/LoRA and sampling settings; the wrapper does not infer or install them.
5. Run the reusable one-command bootstrap:

```bash
bash /workspace/joshbox/vast/bootstrap_all.sh
```

The bootstrap preserves the existing private environment, installs pinned wrapper dependencies and the bundled verified Wan 5B workflow, validates other configured workflow paths, and downloads only missing Wan files. It detects and reuses a healthy ComfyUI port, starts the authenticated wrapper and existing Cloudflare tunnel without duplicates, and verifies `/healthz` plus authenticated `/api/capabilities` before printing `JoshBox Ready`. Set `VIDEO_PROXY_URL` in the private runtime file to enable the required public checks; local health alone does not count as ready. If the tunnel is not managed externally, provide its existing `CLOUDFLARED_TUNNEL_TOKEN` and install `cloudflared` once. Other model families require their own verified exports and model installation. `vast/start_vast.sh` remains available as the lower-level supervisor. Overlapping bootstrap runs are rejected with a lock, and interrupted model downloads resume from private `.part` files.

6. Expose only the authenticated wrapper via the existing protected Vast proxy with trusted HTTPS. A local SSH tunnel can be used for local-only access but is not reachable by the hosted Site. Do not expose ComfyUI itself. The entrypoint will refuse to start a duplicate ComfyUI process; do not run it alongside another launcher on port 8188.
7. Configure the existing Site's protected runtime `VIDEO_PROXY_URL` and `VIDEO_PROXY_TOKEN`. The URL is the wrapper base URL, with a supported path prefix if needed, without credentials/query secrets. The old `COMFY_*` settings remain available for the legacy adapter.
8. Check the GPU connection from the dashboard, generate a short clip, verify real step/node events, wait for private-gallery saving, download the MP4, and test Extend Video. Confirm downloads still work after stopping the GPU.

## Power controls and creative workflow library

Catalogue LoRAs may carry an optional `"modes": ["fast"]` scope. Fast-only accelerators — the M3_V1 / turbo family — are then never offered in Quality and are refused if an operator bakes one into a Quality graph. Untagged entries stay available to every mode. Installed files are re-checked against ComfyUI's live loader list on submission, so a stale catalogue cannot send a missing file.

The phone studio can request **start / stop** for one privately configured Google Cloud VM and one existing Vast.ai instance, with explicit confirmation and a backend guard that only blocks stop while a *recent* job could still finish (a wedged job older than two hours never prevents a shutdown). It never destroys or rents machines. Each GPU wrapper can read an optional operator-managed JSON catalogue of trusted API workflow variants and model-compatible installed LoRAs, with an explicit supported loader slot for adjustable LoRA strength. See [GPU power and workflows](docs/GPU_POWER_WORKFLOWS.md). These controls require a working authenticated Site, provider API credentials, and live GPU verification before production use.

## Using JoshBox from a phone with GCP or Vast

The mobile studio has bottom navigation, a Google Cloud / Vast.ai / Current GPU selector, and per-job GPU affinity. Named profiles require protected server-side `VIDEO_PROXY_GCP_{URL,TOKEN}` or `VIDEO_PROXY_VAST_{URL,TOKEN}` settings. The selector never rents or wakes a GPU. See [the mobile multi-GPU setup guide](docs/MOBILE_GPU_PROVIDERS.md) for the exact phone workflow, Google Cloud setup, required Site authentication/storage, and privacy checks.

## Mobile-first one-command setup

For the complete reusable video setup, use `bash /workspace/joshbox/vast/bootstrap_all.sh`. It now includes MiniMax H3, LTX-Video 13B distilled FP8, HunyuanVideo 1.5 720p CFG-distilled FP8, and Wan 2.2 14B alongside the existing Wan 5B workflow. See [the model pack guide](vast/MODELS.md) for persistent storage, model selection, exact dependencies, supported LoRAs, and required GPU verification. `setup_mobile.sh` remains the smaller Wan 5B-only installer.

After the private repository has been cloned to `/workspace/joshbox`, run:

```bash
bash /workspace/joshbox/vast/setup_mobile.sh
```

The script verifies the GPU and ComfyUI path, creates the wrapper virtual environment, installs pinned requirements, downloads or resumes the Wan 2.2 5B model set directly into the correct ComfyUI folders, and creates a private runtime env file with a random proxy token. It is idempotent and skips completed model files.

See `vast/MOBILE_SETUP.md` for the short phone-oriented path. `vast/onstart.example.sh` is provided for reuse on instances that already contain the private repository checkout and now executes the same idempotent bootstrap. A fresh instance still needs authenticated access to the private GitHub repo before those scripts can run.

The bootstrap installs the uploaded Wan 2.2 5B Quality API graph and fills an empty Quality path automatically. The installed graph maps node 56 to the starting image and node 55 to that image latent. Fast is unconfigured. See `workflows/README.md` for exact mappings, provenance, and the remaining GPU verification.

## Workflow mapping

The workflow files stay on the GPU and retain their model loaders and node links. Use exact placeholder strings only where that workflow supports the input:

`$prompt`, `$negative`, `$image`, `$width`, `$height`, `$frames`, `$fps`, `$steps`, `$seed`, `$motion_bucket`, `$motion_scale`.

`$prompt` and `$image` are required. Numeric substitutions retain their type. The image value comes from ComfyUI's upload receipt. Embedded substitutions such as `portrait of $prompt` are unsupported. Unmapped inputs keep their existing fixed values; related dashboard controls are disabled. Only trusted local GPU workflow graphs are accepted; common hosted API nodes are rejected. This validation is not a sandbox for custom Python nodes.

Native H3 uses 24 FPS and its 17k+5 frame grid (124/243/362 frames for approximately 5/10/15 seconds). Other model presets are starting points, not hardware performance promises. Export and verify each Fast/Quality workflow before assigning the corresponding environment path. Save MP4 output through ComfyUI history.

Additional model paths use `WORKFLOW_WAN14_{QUALITY,FAST}_PATH`, `WORKFLOW_WAN5_{QUALITY,FAST}_PATH`, `WORKFLOW_LTX13_{QUALITY,FAST}_PATH`, and `WORKFLOW_HUNYUAN15_{QUALITY,FAST}_PATH`. Their absence is shown as Setup needed. Configured indicates a valid local file; a real generation is still required to establish that its nodes, models, and outputs work.

## Development and checks

Use the pinned pnpm version and `pnpm install --frozen-lockfile`. On Windows, the Linux-only starter install script is not used. Run `node scripts/run-framework.mjs dev` for the local preview. The portable Sites profile has a localhost-only preview sign-in; production access is handled by Sites and API routes require identity. Do not expose the development server publicly.

```text
pnpm test                       # all Node tests, including job-state and presets
pnpm test:python                # FastAPI wrapper (catalogue, proxy, workflows)
pnpm lint                       # must report 0 errors
pnpm exec next build            # production build
pnpm exec playwright test       # mobile viewports: 360/390/412/768/landscape
node node_modules/typescript/bin/tsc --noEmit
python -m unittest discover -s vast -p 'test_*.py' -v
bash -n vast/start_vast.sh
bash -n vast/setup_mobile.sh
bash -n vast/bootstrap_wan22_5b.sh
bash -n vast/onstart.example.sh
```

`public/studio.html` gets its Tailwind utilities from the committed `public/studio-tailwind.css` — never from a CDN. After adding or changing utility classes in that file, regenerate it with `pnpm build:studio-css` and commit the result.

Playwright runs against `scripts/serve-public.mjs` with every `/api/**` call stubbed, so it tests layout and interaction only, never a GPU. Emulated viewports do not replace a real iPhone/Android check.

Build using the Sites plugin's `build-site.mjs`. If editing browser utility TypeScript, regenerate the vanilla modules with:

```text
node node_modules/typescript/bin/tsc lib/last-frame.ts lib/prompt-suggestions.ts --target es2022 --lib dom,es2022 --module es2022 --skipLibCheck --outDir public
```

The focused checks cover SSE packet fragmentation, workflow grids/modes, opt-in suggestions, authenticated proxy requests, saved output receipts, owner separation, and duplicate suppression. Proxy tests use a clearly isolated ComfyUI fixture, not a real GPU. The final-frame browser check uses a synthetic two-scene MP4. Responsive browser QA checks narrow phone and desktop widths; this is not a physical Android-device test. Bash syntax is checked; actual Ubuntu GPU process startup/signal behavior and real generation remain unverified until the instance is available.

## Sources

- [ComfyUI HTTP routes](https://docs.comfy.org/development/comfyui-server/comms_routes)
- [ComfyUI websocket messages](https://docs.comfy.org/development/comfyui-server/comms_messages)
- [Native H3](https://github.com/Comfy-Org/docs/blob/main/tutorials/video/minimax/minimax-h3-native.mdx)
- [Wan 2.2 workflows](https://docs.comfy.org/tutorials/video/wan/wan2_2)
- [LTX documentation](https://github.com/Comfy-Org/docs/blob/main/tutorials/video/ltx/ltx-2.mdx)
- [HunyuanVideo 1.5 workflows](https://github.com/Tencent-Hunyuan/HunyuanVideo-1.5/blob/main/ComfyUI/README.md)
- [Tailwind browser CDN](https://tailwindcss.com/docs/installation/play-cdn): included as requested; Tailwind describes this CDN runtime as a development tool. A compiled stylesheet is the appropriate later production hardening step.
