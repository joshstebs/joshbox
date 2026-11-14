# JoshBox Google Cloud L4 Spot test: Windows laptop → Android

**Status (8 Nov 2026):** Infrastructure preparation complete; **no GCP instance has been started or rented by ChatGPT**. Google Cloud Compute isn't connected to this chat. The two-hour test-VM script is committed and offline-tested; it must be run from a laptop authenticated to the owner's GCP project. No video render has been verified.

## Live tunnel investigation and repair — November 13, 2026

A connected Cloudflare API inspection confirmed:

- Tunnel \`joshbox-gcp-l4\` (\`4b46e9d9-a082-4058-b24b-e9d675f3f64a\`) is **inactive, with zero active connectors**.
- DNS \`gcp-gpu.syllabiq.ca\` correctly points to that tunnel, and its remotely managed origin is \`http://127.0.0.1:8080\`. Do **not** change the hostname or wrapper port again to fix error 1033.
- Another tunnel, \`joshbox-vast\`, is healthy, and its connectors report a Google Cloud egress address. Do **not** redirect GCP traffic to the Vast tunnel without independently verifying the backend identity.
- The VM's older \`/etc/cloudflared/token\` file was reportedly created before the GCP tunnel existed. A running cloudflared process is not proof that it is connected to the *correct* tunnel.

**Fix from an authorized VM shell:** Use \`scripts/gcp_tunnel_service.sh\` on the GCP VM after confirming local \`http://127.0.0.1:8080/healthz\` works. The repaired script now checks the entered connector token's decoded account and tunnel IDs *before* changing the service, preserves Vast, and restarts the dedicated \`joshbox-gcp-tunnel.service\` (rather than merely enabling an already-running service). Retrieve the *joshbox-gcp-l4* connector token from Cloudflare Zero Trust and enter it into the script's hidden interactive prompt. **Never paste this token into chat, GitHub or logs.**

Then confirm the GCP tunnel actually has connections in Cloudflare; test the public /healthz URL; securely copy the GCP VM's existing private \`VIDEO_PROXY_TOKEN\` into Vercel production as \`VIDEO_PROXY_GCP_TOKEN\`; **redeploy** to make new environment settings available. Do not substitute the existing Vast token or generate an unrelated Vercel token. Finally verify authenticated /api/capabilities, owner-only mobile login, workflow availability and one complete render / private archive / download.

**Cost and access caveat:** Cloudflare/Vercel connector access does not grant SSH access to the GCP VM. These VM-side tasks require a logged-in GCP operator; no VM restart, GPU stop or new GPU rental is part of this source-code repair. A Vercel READY build and a tunnel health response do not prove rendering works.

## Resources prepared (not a live GPU)

- Cloudflare remotely managed Tunnel: `joshbox-gcp-l4` (ID `4b46e9d9-a082-4058-b24b-e9d675f3f64a`).
- DNS: `gcp-gpu.syllabiq.ca` CNAME to that Tunnel, proxied. Origin: **`http://127.0.0.1:8080`**. ComfyUI `:8188` remains localhost-only.
- Vercel JoshBox project has `VIDEO_PROXY_GCP_URL=https://gcp-gpu.syllabiq.ca` in production/preview. `VIDEO_PROXY_GCP_TOKEN` is intentionally **not** configured until the wrapper is running and its private token is safely copied into Vercel.
- Existing `joshbox-vast` Tunnel was not changed. JoshBox's existing production domain and deployed code were not changed.

## GCP configuration

The requested minimum is **at least 24 GB VRAM and 48 GB host RAM**. Google's `g2-standard-12` gives one NVIDIA L4 (24 GB GDDR6), 12 vCPUs and 48 GB RAM. At the time of preparation Google's **us-central1** published Spot VM rate was about **US$0.570044/hour**, not including disk, outbound transfer, public IPv4 or taxes. Spot VMs can be preempted and GPU capacity and quota are not guaranteed.

The script defaults to zone `us-central1-c` and existing name `joshbox-gcp`, based on the previous JoshBox configuration; neither project ID nor existing machine hardware was verified against the live GCP account. The fallback name is `joshbox-spot-l4`.

## Run on the Windows laptop with CommandCode

Use a **separate git worktree**, so CommandCode's recent laptop edits (including M3_V1's intended Fast-only routing) aren't overwritten:

```powershell
cd path\to\joshbox
git fetch origin
git worktree add ..\joshbox-gcp-test origin/feature/gcp-spot-mobile-test
cd ..\joshbox-gcp-test
gcloud auth login
gcloud config set project YOUR_GCP_PROJECT_ID
py -3 scripts/gcp_spot.py inspect
```

Inspect is READ ONLY. It reports whether `joshbox-gcp` or the fallback VM actually has the GPU and RAM requested.

Only after checking the project and output, run the explicit provisioning command:

```powershell
py -3 scripts/gcp_spot.py provision
```

- If `joshbox-gcp` is already a qualifying GPU VM, reuse/start it, **without creating another machine**. Existing VM billing and schedules are not modified.
- Otherwise, reuse a previously created qualifying `joshbox-spot-l4` Spot VM, or create it with the verified `g2-standard-12` size.
- New Spot VM: Ubuntu 22.04, **200 GB pd-balanced boot disk**, SPOT / termination action STOP, no VM service account, and no new ingress firewall rule. Google Cloud must allow the machine, disk, and necessary Spot GPU quota.
- A GCP VM startup script asks systemd to **stop the new test VM after two hours on every boot**. This safeguard does not apply to the existing `joshbox-gcp` VM. Storage and other non-VM charges can persist when stopped. Deleting the Spot VM deletes the default auto-delete boot disk, so save models or outputs first.
- If `--project` or zone differs, use `--project PROJECT_ID --zone ZONE`. Use `--max-hours 1` to reduce the new test VM's auto-stop to one hour.

After creation, inspect/check with:

```powershell
py -3 scripts/gcp_spot.py inspect
py -3 scripts/gcp_spot.py ssh-check --target spot
```

If using your existing qualifying VM, substitute `--target existing`. The SSH probe uses Google IAP (requires the user's IAM/SSH access and IAP network firewall permissions), reads NVIDIA VRAM, RAM and wrapper health, and does not change the instance. If the GPU driver is absent on a fresh Ubuntu VM, this probe fails as expected.

## On the Ubuntu GPU instance

### First-time GPU driver and ComfyUI

Use Google's [official NVIDIA driver installation instructions](https://cloud.google.com/compute/docs/gpus/install-drivers-gpu) and verify `nvidia-smi`. Google documents a supported Ubuntu installer at:

```bash
sudo mkdir -p /opt/google/cuda-installer
cd /opt/google/cuda-installer
sudo curl -fSsL -O https://storage.googleapis.com/compute-gpu-installation-us/installer/latest/cuda_installer.pyz
sudo python3 cuda_installer.pyz install_driver
```

The installer may require rebooting and will not supply image/video models. If `nvidia-smi` already works on your existing VM, **do not reinstall drivers**.

Reuse the existing GPU machine's ComfyUI installation when possible. If a new Spot VM has no ComfyUI, install an appropriate **CUDA-enabled** PyTorch and ComfyUI Python environment following the official ComfyUI setup guide. Then transfer/preserve the **actual tested model weights, custom nodes and API-format workflows** to the VM; repository workflow JSON alone cannot perform a render without weights.

Do not assume the M3_V1 model installed on the **laptop** is available on the GCP disk. If installed for GCP, map it only to the *Fast* workflow (`WORKFLOW_MINIMAX_FAST_PATH` or a verified named Fast entry). Leave Quality's path untouched.

### Install the existing authenticated JoshBox wrapper

Use CommandCode to copy this repository onto the GPU VM (or reuse its existing checked-out clone), then on the VM run:

```bash
cd ~/joshbox
bash scripts/gcp_vm_prepare.sh
```

This script requires working `nvidia-smi`, existing ComfyUI and CUDA-enabled PyTorch. It installs only the **JoshBox wrapper's pinned Python packages**, creates an owner-only `~/.config/joshbox/gpu.env` with a random token if missing, and starts `joshbox-gcp-wrapper.service`. It deliberately **does not** download models, reset workflows or alter M3_V1. Wrapper binds to **127.0.0.1:8080**, not a public port. The site uses server-only bearer authentication.

If the repo is under a different path, run the script from that clone. The script searches for ComfyUI in `/opt/joshbox/ComfyUI`, `/workspace/ComfyUI`, `/opt/ComfyUI` and `~/ComfyUI`; otherwise set `COMFY_DIR` and `COMFY_PYTHON`.

### Attach the dedicated Cloudflare Tunnel

Install `cloudflared` using Cloudflare's official Linux installation steps, then on the VM:

```bash
cd ~/joshbox
bash scripts/gcp_tunnel_service.sh
```

The script prompts for the **`joshbox-gcp-l4` Tunnel token**, hidden as you type. Retrieve it from Cloudflare Zero Trust → Networks → Tunnels → `joshbox-gcp-l4` → Install connector. It stores the token in root-only `/etc/joshbox-gcp-tunnel.env` and starts `joshbox-gcp-tunnel.service`. Do **not** paste the token in chat, GitHub, or logs.

Verify `https://gcp-gpu.syllabiq.ca/healthz` responds after the connector is up. Then verify `/api/capabilities` using the protected bearer token; a public `/healthz` response alone does not mean the GPU and workflows are ready.

### Complete Vercel wiring

In the **JoshBox Vercel project**, set server-only sensitive variable `VIDEO_PROXY_GCP_TOKEN` to the exact `VIDEO_PROXY_TOKEN` from the VM's private `~/.config/joshbox/gpu.env`, only after GPU-side verification. Vercel already has the `VIDEO_PROXY_GCP_URL` value. Do not put either credential into browser JavaScript.

Optional phone start/stop requires separate instance-management settings **after confirming the actual VM project/zone/name**:

```dotenv
GCP_INSTANCE_PROJECT=<verified project>
GCP_INSTANCE_ZONE=us-central1-c
GCP_INSTANCE_NAME=<verified chosen VM name>
GCP_SERVICE_ACCOUNT_JSON=<restricted service account JSON key, server-side sensitive>
```

Use a service account with minimum `compute.instances.get/start/stop` permissions and an owner-scoped Vercel API. Never expose service account JSON to the mobile client. The power-control API rejects stop requests if JoshBox knows of unfinished or uncertain jobs; the standalone laptop CLI `stop` command is a manual operation and the user must check for active jobs first.

## Final mobile test

**Important:** The mobile provider selector, Vercel-native authentication and GPU power controls are currently in **stacked PRs #5, #6 and #7**, not confirmed on the live production site. Merge/deploy only after authenticated functional QA. Vercel preview deployments alone cannot access the production-scoped Cloudflare Access / data-service secrets.

1. Open the **authenticated** JoshBox app on Android; select **Google Cloud** and verify the L4 GPU capabilities are ready.
2. Select a workflow with actual installed weights (not an unavailable draft). Start a short image-to-video job in the verified mode.
3. Confirm HTTP 202 returns promptly and polling survives closing and reopening the browser.
4. Wait for the MP4 to be copied into **private Vercel Blob**, and confirm playback/download on mobile data. Never stop the GPU before archive confirmation.
5. Stop the Spot VM after the test. Expect persistent disk charges to continue.

## Links

- [G2 L4 specs](https://cloud.google.com/compute/docs/accelerator-optimized-machines)
- [Google Spot pricing](https://cloud.google.com/spot-vms/pricing)
- [GCP GPU installation](https://cloud.google.com/compute/docs/gpus/install-drivers-gpu)
- [Google Cloud Spot VM preemption](https://cloud.google.com/compute/docs/instances/spot)
- [Cloudflare Tunnel docs](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
