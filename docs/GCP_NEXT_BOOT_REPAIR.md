# JoshBox GCP — next boot readiness and Work-mode handoff

Updated: 2026-11-13. This runbook is for the existing VM and persistent disk, **not** a new deployment.

## Verified and reported current state

- Target: GCP project `project-1c4c68c8-0b14-481a-80a`, zone `northamerica-northeast2-a`, instance `joshbox-gcp-toronto` (reported as `TERMINATED` by Command Code after repeated checks).
- Persistent disk `joshbox-spot-h3` is the sole reported copy of installed ComfyUI/models. Never delete or replace it without a verified separate backup.
- Cloud NAT `joshbox-gpu-nat` was removed after shutdown; the router remains. Check control-plane status again before relying on this report.
- Cloudflare tunnel `joshbox-gcp-l4` (`4b46e9d9-a082-4058-b24b-e9d675f3f64a`) was verified inactive, and its public ingress is correctly set to `gcp-gpu.syllabiq.ca` → `http://127.0.0.1:8080`. Its CNAME targets that tunnel.
- `joshbox-vast` and `oracle-sports-backends` are unrelated healthy tunnels. Never rewrite or repoint them to make GCP appear healthy.
- Vercel project `joshbox` has `VIDEO_PROXY_GCP_URL` but lacks `VIDEO_PROXY_GCP_TOKEN`. Other `GCP_*` values are configured but have not been fully validated against the live VM.

## Phase 1 — Free/offline checks (authorized without GPU start)

1. Inspect the current GitHub main branch, CI, Cloudflare tunnel/DNS configuration and Vercel **variable names only**. Do not print decrypted tokens.
2. Audit the VM definition, instance power status, persistent disk, Cloud NAT and any unused billable IPs or snapshots through Google Cloud control-plane access **without booting anything**.
3. Prepare the VM-side repair steps from `scripts/gcp_vm_prepare.sh`, `scripts/gcp_tunnel_service.sh` and `scripts/gcp_connection_check.sh`.
4. Identify where the existing wrapper service and private `VIDEO_PROXY_TOKEN` live on disk; access them only once a separately approved, time-boxed boot is under way.
5. Produce a clear go/no-go checkpoint, and a **real VM stop safeguard** that does not depend on visiting `GET /api/instances`: the Vercel route's runtime check only runs when called.

## Phase 2 — Only after explicit authorization to incur Google Cloud charges

1. Confirm actual GPU price, project/zone/name, disk attachment and an upper bound on cost and runtime. Reuse the existing VM: never create a second VM or rent hardware automatically.
2. Start the existing VM. Create the minimum necessary **dedicated** NAT only after the start succeeds; keep it separate from shared networks. Create/verify an independent max-runtime auto-stop safeguard.
3. Verify `nvidia-smi` and ComfyUI on `127.0.0.1:8188`. Never reinstall the driver or redownload models if they already work.
4. Ensure the wrapper uses `127.0.0.1:8080` **only**, not `0.0.0.0:8080`; preserve existing `VIDEO_PROXY_TOKEN` and workflow paths. Install/restart the supervised wrapper without exposing `:8188`.
5. Obtain the **current rotated GCP tunnel token** from Cloudflare's authorized API or dashboard, and transfer it through a secure agent/terminal mechanism, never chat, logs, GitHub or URLs. If unattended credential transfer is unavailable, ask for a private interactive handoff rather than claiming success.
6. Store that token in an owner-only, mode-600 file, then run `CF_TUNNEL_TOKEN_FILE=/path/to/gcp-tunnel-token bash scripts/gcp_tunnel_service.sh` **as the file-owning nonroot VM user**. The script checks the correct tunnel/account identity and applies the value to its root-only service environment.
7. Remove temporary token copies after verified installation. Check actual Cloudflare connector registration, not only `systemctl is-active`. If tunnel 1033 persists, investigate egress/NAT, duplicate cloudflared processes and wrong-token services without touching Vast.
8. Run `bash scripts/gcp_connection_check.sh` on the VM and follow up independently on any FAIL/WARN. A local or public `/healthz` 200 alone never proves readiness.
9. Securely pair the **existing VM wrapper token** with the Vercel production sensitive variable `VIDEO_PROXY_GCP_TOKEN`, preserving the separate legacy/Vast token. Redeploy production only after verifying owner auth and checking the scope of deployment changes.
10. Test production owner login, `/api/connection`, authenticated `/api/capabilities`, at least one installed MiniMax H3 workflow, and a complete small real render (submission → progress → private archive → gallery → mobile playback/download). Do not claim success based on mocked E2E tests.
11. Stop the VM after the render is archived and independently verify state `TERMINATED`; remove only its unused dedicated NAT; verify disk survives and no unexpected billable compute/network resources remain.

## Success criteria / reporting

Report evidence for each layer: VM, local ComfyUI, localhost-only wrapper, tunnel identity/registration, public route, matching token pairing, signed owner login, one real MiniMax H3 render, persistent private archive, playback, cost watchdog, final shutdown.

If any layer fails, report the exact blocker with safe redaction and a recommended next action. Do not mark JoshBox production ready without evidence. Never expose a bearer token in source code, screenshots, GitHub Actions logs, Vercel public variables, browser storage or query parameters.

**No GPU start, stop, deletion, NAT recreation or image creation is authorized merely by reading this runbook.** Obtain explicit approval for each billable or destructive transition.
