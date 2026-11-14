# JoshBox Toronto GCP recovery

Recover the existing `joshbox-gcp-toronto` instance and preserve its `joshbox-spot-h3` persistent disk. Use only the JoshBox GCP resources in project `project-1c4c68c8-0b14-481a-80a`, zone `northamerica-northeast2-a`. Vast and Oracle are outside this procedure.

The Cloudflare account uses the remotely managed `joshbox-gcp-l4` tunnel (`4b46e9d9-a082-4058-b24b-e9d675f3f64a`). Its proxied CNAME and ingress route `gcp-gpu.syllabiq.ca` to `http://127.0.0.1:8080`. The Vercel production site is `https://joshbox.syllabiq.ca` in `stebs-co/joshbox`.

## Preflight while the VM is off

Run from an authorized Google Cloud terminal. Capture the outputs below, which omit instance metadata and secrets.

```bash
project=project-1c4c68c8-0b14-481a-80a
zone=northamerica-northeast2-a
region=northamerica-northeast2
vm=joshbox-gcp-toronto
disk=joshbox-spot-h3

gcloud compute instances describe "$vm" --project="$project" --zone="$zone" \
  --format='yaml(name,status,machineType,scheduling,resourceStatus.terminationTimestamp,disks.source,disks.type,disks.autoDelete,networkInterfaces.network,networkInterfaces.subnetwork,networkInterfaces.accessConfigs.name)'
gcloud compute disks describe "$disk" --project="$project" --zone="$zone" \
  --format='yaml(name,status,type,sizeGb,users)'
gcloud compute routers list --project="$project" --filter="region:$region" \
  --format='table(name,region.basename(),network.basename())'
gcloud compute addresses list --project="$project" --filter="region:$region" \
  --format='table(name,status,users)'
```

1. Confirm `TERMINATED`, the named disk is attached and the instance is eligible for STOP without discarding any Local SSD. Confirm operator permissions for an IAP SSH session and for starting, stopping and reading this VM.
2. Describe candidate routers and list their NATs. Match the VM's VPC, region and subnet. The older runbook and `scripts/gpu-session.mjs` have different NAT names. Resolve the real names from the account or prior operation records. Check subnet consumers and existing egress before any NAT change.
3. Choose a maximum session duration together with the compute and NAT budget. Use current pricing for the observed machine type and provisioning model. Record the cleanup owner and retain an authenticated Google Cloud terminal throughout the test.
4. Configure the independent Compute Engine runtime cap while the VM is stopped. This changes scheduling on the existing VM. From the same terminal, set `max_duration` to the agreed duration in gcloud format such as `90m` and run:

```bash
: "${max_duration:?Set the agreed maximum duration first}"
gcloud compute instances set-scheduling "$vm" --project="$project" --zone="$zone" \
  --max-run-duration="$max_duration" --instance-termination-action=STOP
gcloud compute instances describe "$vm" --project="$project" --zone="$zone" \
  --format='yaml(status,scheduling.provisioningModel,scheduling.instanceTerminationAction,scheduling.maxRunDuration,scheduling.terminationTime)'
```

Require `TERMINATED`, the expected duration and explicit `STOP` before proceeding. Choose `max_duration` **no larger than the app's `GCP_MAX_RUNTIME_MINUTES`** (default 90 m) or raise that Vercel variable to match: since the shutdown-policy gate, Studio refuses to start the VM unless `scheduling.maxRunDuration` is at most that budget and `instanceTerminationAction` is `STOP`. A one-shot `scheduling.terminationTime` does not satisfy the gate. Starting with `gcloud` **bypasses the Studio's Start check**, so configure this cap before the first start; with no cap and no app polling, the VM bills until someone stops it. The Compute Engine cap is the independent safeguard because it applies even if Vercel, the VM guest or the browser is unavailable. It can interrupt an active job. Reserve time before the deadline for archiving, a restart check and cleanup. Keep an operator stop and cleanup checkpoint for NAT, which the runtime cap does not delete.

References [Compute Engine runtime limits](https://docs.cloud.google.com/compute/docs/instances/limit-vm-runtime) and [IAP TCP forwarding](https://docs.cloud.google.com/iap/docs/using-tcp-forwarding).

## Authorized GPU session

### Start and restore egress

1. Start the existing VM with `gcloud compute instances start "$vm" --project="$project" --zone="$zone"`. Wait for observed `RUNNING` and verify `resourceStatus.terminationTimestamp` is set to the expected deadline. If stock is unavailable, record the API error and leave NAT alone. If the independent deadline is missing, stop and verify `TERMINATED`.
2. For a private VM, use IAP with `gcloud compute ssh "$vm" --project="$project" --zone="$zone" --tunnel-through-iap`. If outbound internet is needed and there is no approved egress, create only the verified dedicated NAT on the existing router after the VM reaches `RUNNING`. Use `--nat-custom-subnet-ip-ranges` with the verified subnet, after confirming the intended scope and absence of conflicting/shared NAT. Record the exact resource and its consumers. The Studio Start button only starts the VM, so it does not restore egress after dedicated NAT cleanup. Use this procedure for the first start and for subsequent cold starts when egress was removed.
3. Avoid `gpu:up` and `gpu:down` for this repair: their default router/NAT names differ from this VM's. Their spend behaviour is now safe — `up` refuses to start without the recurring STOP cap and creates no NAT unless the VM reaches `RUNNING`; `down` deletes only the NAT, and only after confirming both `TERMINATED` and that no other VM in the region is live — but they will not find a differently named NAT. Keep the router.

### Repair services and verify the route

1. Identify the existing service user, checkout, GPU environment file, ComfyUI directory and Python, data directory, workflow paths and currently running service owners. Inspect service metadata locally and keep secret-bearing arguments, files and logs out of the transcript. Record `nvidia-smi -L`, mount/attachment evidence and the existing ComfyUI version. Confirm the checkout and VM launch paths correspond to the tested repair commit. Preserve local work and keep private rollback copies of units and configuration. Do not reinstall working drivers, ComfyUI, models or workflows.
2. Drain active work before replacing any conflicting service. If necessary, disable only a confirmed stale JoshBox GCP unit. Use the existing nonroot service owner and set `GPU_ENV_FILE` to the existing wrapper environment file. Supply `COMFY_DIR` and `COMFY_PYTHON` explicitly if autodetection does not match the installed paths. Confirm the existing environment file uses the intended `APP_DIR`, `APP_PYTHON`, data and workflow paths, then run `bash scripts/gcp_vm_prepare.sh`. It forces the loopback bind and adds the non-secret `JOSHBOX_DEPLOYMENT_ID` (default `joshbox-gcp`) that `/healthz` reports. The unit starts the existing ComfyUI on loopback port 8188 or reuses a healthy local installation, and runs the supervised wrapper on loopback port 8080.
3. Retrieve the current rotated token for `joshbox-gcp-l4` privately. Use cloudflared 2025.4.0 or newer with token-file support. From the VM, use the hidden prompt in `bash scripts/gcp_tunnel_service.sh` or supply an owner-readable mode-600 file via `CF_TUNNEL_TOKEN_FILE`. It checks account and tunnel identity, stores the token in a root-only file, and re-enables/restarts the dedicated unit. Remove temporary credential copies. After verification, remove the superseded JoshBox GCP token environment file if it no longer serves a rollback need. Keep tokens out of arguments, transcripts, diagnostics and Git.
4. Verify actual Cloudflare connector registration for the tunnel ID and local connector. Record service state, registered connections, public `/healthz` HTTP 200, and unauthenticated `/api/capabilities` HTTP 401. Run `GPU_ENV_FILE="$existing_gpu_env" bash scripts/gcp_connection_check.sh` as the service owner. It checks both enabled/active units, private listeners, competing `cloudflared` units or processes (reported, never disabled), that the local and public `/healthz` name the same non-secret deployment ID, public availability, valid wrapper authentication and a ready H3 workflow. Connector registration is verified separately in Cloudflare; it is not inferred from a 200. HTTP 530 with Cloudflare error 1033 and zero connectors point to a missing connection. Check approved egress, cloudflared logs locally, and credential rotation. A running systemd process by itself does not establish edge registration.

References [Cloudflare tunnel token handling](https://developers.cloudflare.com/tunnel/reference/tunnel-tokens/) and [cloudflared run parameters](https://developers.cloudflare.com/tunnel/reference/run-parameters/).

### Pair Vercel and prove Android end to end

1. Transfer the exact existing GPU-side `VIDEO_PROXY_TOKEN` to `VIDEO_PROXY_GCP_TOKEN` as a Production-only sensitive variable in `stebs-co/joshbox`. Use approved private transfer or operator secret entry. Keep the legacy/Vast variable separate. Verify metadata only, and redeploy the intended production revision so it consumes the new setting.
2. On Android, authenticate to `https://joshbox.syllabiq.ca` as the owner. Fetch `GET /api/instances?provider=gcp` within the approved session window to verify live WIF and the configured VM. Fetch `GET /api/connection?provider=gcp` to test Vercel through the tunnel to the authenticated GPU capabilities endpoint. Require `provider: gcp`, `connected: true` and an installed MiniMax H3 mode and workflow marked ready.
3. Submit one small render using that workflow's supported frame grid and settings. Record its job ID, provider, chosen workflow, completion and archive timestamps. Check **Saved** in the private gallery and play/download the MP4 on Android. Confirm a signed-out request to the media is denied. Keep signed URLs and credentials out of the report.
4. Check restart persistence with a controlled stop/start of the same VM during the authorized window, retaining the approved session NAT only if it was needed. Each start resets the Compute Engine duration. Track the original approved session budget across both boots. Verify both units start on their own, a Cloudflare connector reappears, and the Android connection recovers. After final shutdown, verify the archived MP4 still plays with the GPU off.

References [Vercel environment redeploy](https://vercel.com/docs/environment-variables/managing-environment-variables) and [sensitive variables](https://vercel.com/docs/environment-variables/sensitive-environment-variables).

### Close out even if the test fails

1. Stop the existing VM with `gcloud compute instances stop "$vm" --project="$project" --zone="$zone"`. Independently re-run `instances describe` and require `TERMINATED`; re-run `disks describe` and verify the original disk remains attached and present.
2. Remove only the unused dedicated NAT that was explicitly in scope. Recheck its consumers, delete by verified name/router/project/region, then list NATs again and verify the original router remains. Do not classify authorization or API errors as resource absence.
3. Record the boot and shutdown times, final VM/disk/NAT evidence and any remaining resource charges. Consider a machine image only after the working environment and restart have been independently verified. Image creation and any future original-disk deletion require separate authorization.
