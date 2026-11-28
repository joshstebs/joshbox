# JoshBox: staging isolation and Google Colab handoff

## Confirmed account state (2026-11-27)

Cloudflare production hostname `joshbox.syllabiq.ca` and nominal staging hostname
`joshbox-staging.syllabiq.ca` both currently target `joshbox-studio`.
**They are not isolated. Do not deploy JoshBox V3 to that existing Worker as a staging test.**

The staging hostname already has its own Cloudflare Access application,
with an allow policy limited to the owner email. This protects the hostname
but does not make the backing Worker, database or bucket separate.

The production Worker uses private D1/R2 storage, a data service and
a Vast.ai proxy. Never copy production data-service secrets or bindings into
the staging Worker. Access to a stage URL is not proof of storage isolation.

## First no-cost stage: separate, read-only Worker

1. From this repository checkout run `pnpm install --frozen-lockfile`,
   `pnpm run build:cloudflare`,
   `node scripts/prepare-cloudflare-staging.mjs`,
   `node scripts/check-cloudflare-staging.mjs`,
   and `pnpm exec wrangler deploy --dry-run --config dist/server/wrangler.staging.json`.
2. Deploy the generated `dist/server/wrangler.staging.json` **only to the
   separate** `joshbox-studio-staging` Worker, using Wrangler in the
   authorized account. It deliberately has no D1, R2, data-service, or GPU
   credentials; protected pages can render, but authenticated API functions
   are intentionally disabled/fail closed.
3. Check the staging Access policy again. Only then repoint **only**
   `joshbox-staging.syllabiq.ca` to `joshbox-studio-staging`.
   Do not change `joshbox.syllabiq.ca` or production bindings.
4. Verify an unsigned browser cannot access private endpoints, that static
   studio assets load behind Access, and that attempted generation does not
   start any GPU. A read-only stage is not full end-to-end validation.

## Later: functional staging with separate resources

A functional stage requires its own D1 database, R2 bucket, data service
and server secrets, a staging-only Access audience and (only if actually
needed) a safe test GPU endpoint. Do **not** share the production media
bucket or production user database. No GPU automatic startup by default.
Apply storage migrations to the **staging** database only and use small
per-test retention. Ensure a stop/deletion plan before paid GPU tests.

## Google Colab

JoshBox is a **private GitHub repository**. The notebook handoff is designed
to accept an authenticated GitHub **Download ZIP** of `main`; this avoids
pasting an access token into a notebook. Unzip it in Colab using the notebook's
safe extractor, run the offline unit tests, inspect installed CUDA hardware
and workflow compatibility. No ComfyUI weights are downloaded and no GPU
rental or rendering is initiated automatically.

For an actual generation test, provide a separate authorized runtime with the
model files, native ComfyUI nodes, VRAM headroom and outputs. Colab free GPU
availability, runtime lifetimes and allowed activities are not guaranteed;
do not use it as permanent hosting. Never put Cloudflare or provider secrets
in notebook output or share them with a public Colab link.

## Gates before production rollout

- JoshBox `main` CI green (GPU, TypeScript, Cloudflare build/local smoke).
- Real stage uses an isolated Worker, Access policy and storage, not an alias.
- `/api/connection` reports installed models/nodes; unsupported workflows
  visibly show missing requirements.
- One authorized 5–10 second H3 or Wan clip runs with truthful status and
  can be played/downloaded from a private gallery; double-submit does not
  start a second job; cleanup/shutdown is verified.
- Physical Android Chrome sign-in, form, responsive controls and private
  playback/download are checked.
- Only after those gates should `joshbox.syllabiq.ca` be deployed.

### What has not happened automatically

This repository change does not deploy Cloudflare production or staging,
change DNS, attach a custom domain, create paid resources, or run GPU
inference. These are separately gated operational changes.
