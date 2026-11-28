
# JoshBox V3

## Provider comparison and estimates

Studio checks Vast.ai’s verified, rentable single-GPU offers and Google Cloud’s regional G2 Spot prices. Vast.ai’s score measures host reliability. GCP checks machine definitions and project Spot CPU and GPU quota. A passing quota check leaves zonal capacity unknown until Compute Engine allocates the VM. No availability check rents an instance. Separate read-only credentials allow one provider’s results to load if the other provider is unavailable.

- `VAST_MARKET_API_KEY` needs search access only. `VAST_QUOTE_DISK_GB` is 160 by default. Vast marketplace listings use on-demand rates and report disk and transfer separately. The shortlist uses up to 48 returned offers, keeps the cheapest listing per known machine, and prioritizes different GPU models and VRAM sizes. When at least three known machines share a GPU model and VRAM size, Studio displays the lower median for that search sample alongside the live quote. The sample is ordered by price and represents the returned offers. The existing Vast instance’s price is fetched through the existing instance configuration.
- `GCP_BILLING_API_KEY` is a restricted key for the Cloud Billing Pricing API. Compute Engine reads need the configured identity and permission for project, region, machine, instance and disk metadata. The built-in SKU map covers Iowa, Toronto and Northern Virginia. The comparison checks Iowa and Toronto plus the configured VM’s zone where supported.
- `GCP_DISK_PRICE_SKUS` is a JSON object keyed by region and disk type, for example `{"us-central1/pd-balanced":"REPLACE-WITH-REVIEWED-SKU"}`. Google quotes use the configured VM’s persistent disk sizes. Alternative shapes use the same disk-cost assumption. `GCP_OTHER_HOURLY_USD` accounts for independently configured NAT, static addresses and other hourly charges. Enter zero only after verifying the applicable charges. `GCP_QUOTE_EGRESS_USD_PER_GB` is optional and labels transfer as excluded when absent.
- Estimates use the selected frame count, resolution and steps. H3 Fast on L4 scales the previously observed 500-second, 124-frame, four-step run. Other combinations use a 15–45-minute planning range until benchmarked. Cold assumptions are 3 minutes for GCP or 8 for Vast, plus 1 minute to save. Transfer assumes 4 MB in and 20 MB out when rates are available. Costs are in USD and exclude taxes, retry attempts, app hosting and retained disk time outside the estimate. Skips, preemptions, and longer warmups can change the bill.

Provider references include the [Vast.ai offer API](https://github.com/vast-ai/docs/blob/main/api-reference/openapi/yaml/search_offers.yaml), [Google Cloud Pricing API](https://docs.cloud.google.com/billing/docs/how-to/get-pricing-information-api), [regional G2 Spot SKUs](https://cloud.google.com/skus/sku-groups/spot-preemptible-g2-vms) and [Compute Engine allocation quotas](https://docs.cloud.google.com/compute/resource-usage).

## Opt-in one-video GCP session

The Studio mode is disabled by default. Enable it in an authorized, isolated environment only after verifying private R2 archival, a working GCP video proxy, and existing egress. Apply [the GPU-session schema](../storage/gpu-sessions.sql) to the private data-service D1 database, not the media budget database. Before enabling the flag, verify these conditions.

1. Configure a dedicated, stopped Spot VM with the label `joshbox-auto-power=enabled`. Its recurring Compute Engine termination action must be STOP, with automatic restart and graceful shutdown disabled. Keep instance schedules and external start or stop automation off for this dedicated target. Provide existing tunnel egress and account for all independently billed resources. This feature makes no NAT, router, disk, or IAM changes.
2. Set `JOSHBOX_GCP_AUTO_POWER=true`, `JOSHBOX_GCP_MAX_HOURLY_USD` to a positive value at or below 1, and `GCP_MAX_RUNTIME_MINUTES` to the approved cap, 10–90 minutes. The actual VM policy must fit within this cap. Use separate read credential and fixed-target start/stop IAM permissions where available. Vercel-specific workload identity is unavailable on the Worker and the current production cutover still needs a verified Google identity for power control.
3. In Studio choose Google Cloud, refresh prices, then explicitly confirm **Start for one video**. The server re-reads quote, quota, machine identity and STOP policy and uses a durable one-session claim and a Compute Engine request ID. The UI waits for Compute Engine and the authenticated workflow capability check.
4. One accepted render consumes the session. JoshBox requests an early stop after the result is saved to the private gallery and the same VM boot is verified. Compute Engine’s recurring deadline covers abandoned sessions, failed renders, disconnected clients and uncertain stop responses. Retained storage and independently managed egress can bill after VM stop.

The hourly limit is an admission check against fresh catalog prices and configured overhead. Google does not offer a project-wide hard dollar cap through this API. The built-in recurring STOP policy caps the VM runtime. Vast marketplace actions remain read-only. Existing manual instance controls are separate.

## Model changes

| Preset | Before | V3 |
| --- | --- | --- |
| Wan 2.2 A14B Quality | 1024×576, 20 steps split 10+10 | 1280×720, 81 frames at 16 FPS, 30 default total steps split 15+15. Even totals from 20 to 30. CFG 3.5, Euler/simple, shift 5 for both experts, Wan 2.1 VAE, negative prompt enabled. |
| Wan 2.2 A14B Fast | No bundled Fast graph | Explicit 4-step draft with the high- and low-noise LightX2V pair, CFG 1 and Euler/simple. Both locally installed adapter files are required. The pinned optional assets are listed in the catalog and the bootstrap does not download them. |
| H3 Quality | 1344×768, 20 steps, model-default shifts | 1344×768, 124 frames at 24 FPS, 20 default steps, BasicGuider, res_multistep/simple, explicit native video/audio shifts 12/3. Matching audio and video VAEs feed the same MP4. |
| H3 Fast | 1344×768, eight-step FL2V Turbo | 960×544 draft default at 24 FPS, 124 frames and the existing eight-step FL2V Turbo graph. Quality refuses known Fast-only adapters, including M3_V1. |
| Wan 2.2 TI2V-5B | 1024×576, 81 frames at 16 FPS | 1280×704, 121 frames at 24 FPS, 20 default steps, CFG 5, shift 8, Wan 2.2 VAE. Retains the upstream `uni_pc`/simple sampler. |
| HunyuanVideo 1.5 | CFG-distilled 720p graph | Retains its separate 50-step CFG 1 workflow and matching checkpoint. Base, step-distilled and SR packs are not inferred. |
| LTX 13B | Distilled 0.9.8 workflow | Uses the published 768×512 baseline and retains the existing sampler graph. The two sigma fields have different roles in the upstream graph. LTX-2, 2.3 and 2.5 are unavailable until their exact installed packs and native workflows are verified. |

The wrapper checks actual ComfyUI node schemas, loader choices, links and fixed controls at capabilities and submission. Those checks establish installed compatibility. A successful render is a separate verification. Optional H3 ending images are offered only when the installed node exposes `last_frame`. The prompt builder previews the native H3 scene, ambience and score fields before applying them and supports optional continuous-take wording. Optional browser-side center cropping preserves aspect ratio.

No new weights or nodes were installed. No finishing stages are enabled. SeedVR2, RIFE and FlashVSR need an inventory and an independent render check before activation. Keep the input MP4 and use a new output variant after validating that original audio timestamps, FPS and duration are preserved. TeaCache, alternative attention modes, offload changes and automatic installation are outside this change.

References include [Wan’s ComfyUI template](https://github.com/Comfy-Org/workflow_templates/blob/main/templates/video_wan2_2_14B_i2v.json), [the native Wan 5B template](https://github.com/Comfy-Org/workflow_templates/blob/main/templates/video_wan2_2_5B_ti2v.json), [MiniMax H3’s official prompt guide](https://github.com/MiniMax-AI/MiniMax-H3/blob/main/.agents/skills/h3-prompt-writing/references/base-en.txt), [the pinned native H3 node](https://github.com/Comfy-Org/ComfyUI/blob/8f04fd6ecf4a548937971e840af2a985529fab76/comfy_extras/nodes_minimax_h3.py), [Tencent’s Hunyuan inference configurations](https://github.com/Tencent-Hunyuan/HunyuanVideo-1.5#optimal-inference-configurations), and [Lightricks’ pinned LTX 13B reference](https://github.com/Lightricks/ComfyUI-LTXVideo/blob/445e087a43b95b57ef765874b6787446ec72546c/example_workflows/13b-distilled/ltxv-13b-dist-i2v-base-fp8.json).

## Fork and release review

The November 20–27, 2026 public GitHub search returned 24 forks. JoshBox adapts SkyPilot’s grouping and lower-median calculation in its read-only Vast.ai comparison. The port works with the existing quote response and adds no package dependencies. Mission Control and Paperclip (MIT) target agent costs. AutoClip (MIT) targets video repurposing. Open Higgsfield and ACE-Step UI had no verified license in the checked fork trees. The Wan A14B Fast graph builds on JoshBox’s own PR #23 and its pinned publisher assets. [Pinned SkyPilot source](https://github.com/joshstebs/skypilot/blob/fd2bc3a255e1764095b13124e2697ccf459b69b5/sky/catalog/data_fetchers/fetch_vast.py) · [Apache-2.0 license and adaptation notice](../vendor/skypilot-vast.LICENSE)

Current `main` documents the Cloudflare Worker cutover from merged PR #22. The public hostname issued a Cloudflare Access redirect during review. The latest Vercel production record was a rollback deployment from `3630b48`. Open PRs #2, #17, #20, #21, #23 and #24 were based on main. #23 overlaps Wan adapters and #24 overlaps model validation. Keep both separate until review resolves the overlap. The previous #5–#9 chain was no longer open when reviewed.

## Fixed-seed comparison

On an explicitly approved, already prepared GPU, use seed 42 and the same source image, prompt, aspect, mode and model revision for the old and new run. Save each result separately. Capture GPU/VRAM, checkpoint and workflow hashes, generation and warmup time, disk free space, and the following observations.

| Scene | Example instruction | Check |
| --- | --- | --- |
| One-person portrait | A person turns toward the light and blinks once. The camera stays fixed. | Face similarity, eye, skin and silhouette stability |
| Hands visible | A seated person raises one hand in a deliberate wave, then returns to their starting pose. | Finger count and shape, occlusion, consistency across frames |
| Two-person interaction | Two people exchange a nod from opposite sides of a counter. Both keep their hands visible and separate. | Stable identities and body boundaries |
| Motion with static background | A cyclist rolls slowly across the center of a locked-off frame, with the buildings unchanged. | Background drift, added objects, lighting changes |
| H3 sound and continuous take | In one shot, the speaker says “That’s ready” once while setting a ceramic cup on the table. Add the cup tap and room tone. | Viewer-measured dialogue and impact sync, 24 FPS, matching audio/video duration |

In the approved Android staging environment, sign in with Chrome, choose a provider, open **Compare GPU prices** and rotate the screen. Select a verified preset, preview a prompt and confirm its estimate updates with frame count. With an approved prepared GPU, render one short H3 Fast clip. Open it from the private gallery, seek halfway, listen for audio and tap download. Watch the GCP instance status through shutdown if one-video mode is enabled, and confirm that the gallery copy continues to play.
