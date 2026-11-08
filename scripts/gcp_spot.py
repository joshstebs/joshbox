#!/usr/bin/env python3
"""Inspect/reuse a JoshBox GCP GPU VM, or explicitly provision a 24 GB L4 Spot VM.

Cross-platform: Python 3 + Google Cloud CLI on Windows, macOS, or Linux.
Nothing is provisioned or started by the default 'inspect' subcommand.
Secrets are NEVER accepted as command-line arguments or printed.
"""
from __future__ import annotations
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass

MACHINE_GPU = {
    "g2-standard-4": 1, "g2-standard-8": 1,
    "g2-standard-12": 1, "g2-standard-16": 1,
    "g2-standard-24": 2, "g2-standard-32": 1,
    "g2-standard-48": 4, "g2-standard-96": 8,
}
KNOWN_GPU_GB = {"nvidia-l4": 24, "nvidia-h100-80gb": 80, "nvidia-a100-80gb": 80, "nvidia-a100-40gb": 40,
                "nvidia-tesla-a100": 40, "nvidia-tesla-p100": 16, "nvidia-tesla-t4": 16}
NOT_FOUND = ("was not found", "not found", "does not exist", "could not fetch resource")


def call(arguments: list[str], *, timeout: int = 90, permit_absent: bool = False) -> str | None:
    try:
        completed = subprocess.run(["gcloud", *arguments, "--quiet"], text=True,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=False)
    except FileNotFoundError as exc:
        raise RuntimeError("Google Cloud CLI (gcloud) is missing. Install it and run 'gcloud auth login'.") from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("Google Cloud CLI timed out while checking the instance.") from exc
    if completed.returncode:
        if permit_absent and any(part in completed.stderr.lower() for part in NOT_FOUND):
            return None
        # Avoid echoing raw error payloads that might contain tokens or account details.
        message = completed.stderr.strip().splitlines()
        detail = message[-1][:400] if message else "unknown error"
        raise RuntimeError("gcloud failed: " + detail)
    return completed.stdout.strip()


def project_from_config() -> str:
    value = call(["config", "get-value", "project"])
    if not value or value == "(unset)":
        raise RuntimeError("No GCP project selected. Use --project PROJECT_ID or 'gcloud config set project PROJECT_ID'.")
    return value


def describe(project: str, zone: str, name: str) -> dict | None:
    output = call(["compute", "instances", "describe", name, "--project", project,
                   "--zone", zone, "--format=json"], permit_absent=True)
    return json.loads(output) if output else None


def ram_mb(project: str, zone: str, machine_type: str) -> int:
    output = call(["compute", "machine-types", "describe", machine_type, "--project", project,
                   "--zone", zone, "--format=json"])
    return int(json.loads(output)["memoryMb"])


@dataclass
class Vm:
    name: str
    status: str
    machine: str
    ram_gib: float
    gpu_type: str
    gpu_count: int
    gpu_gb: int
    spot: bool

    @property
    def meets_minimum(self) -> bool:
        return self.ram_gib >= 48 and self.gpu_gb >= 24


def summarize(project: str, zone: str, data: dict) -> Vm:
    machine = data["machineType"].rsplit("/", 1)[-1]
    ram = ram_mb(project, zone, machine) / 1024.0
    accelerators = data.get("guestAccelerators", [])
    gpu_type = "nvidia-l4" if machine in MACHINE_GPU else ""
    gpu_count = MACHINE_GPU.get(machine, 0)
    if accelerators:
        # G2 machine family includes its GPU, while other types specify it explicitly.
        gpu_type = str(accelerators[0]["acceleratorType"]).rsplit("/", 1)[-1]
        gpu_count = sum(int(a.get("acceleratorCount", 0)) for a in accelerators)
    gpu_gb = KNOWN_GPU_GB.get(gpu_type, 0) * gpu_count
    return Vm(name=data["name"], status=str(data.get("status", "UNKNOWN")),
              machine=machine, ram_gib=ram, gpu_type=gpu_type or "unknown",
              gpu_count=gpu_count, gpu_gb=gpu_gb,
              spot=data.get("scheduling", {}).get("provisioningModel") == "SPOT")


def inspect_one(project: str, zone: str, name: str) -> Vm | None:
    raw = describe(project, zone, name)
    if raw is None:
        print(f"{name}: not found")
        return None
    vm = summarize(project, zone, raw)
    print(f"{name}: {vm.status} / {vm.machine} / {vm.ram_gib:g} GiB RAM / "
          f"{vm.gpu_count} x {vm.gpu_type} ({vm.gpu_gb} GB total GPU RAM) / "
          f"{'Spot' if vm.spot else 'standard'} / "
          f"{'MEETS requirements' if vm.meets_minimum else 'does NOT meet verified minimum'}")
    return vm


def start_vm(project: str, zone: str, vm: Vm) -> None:
    if vm.status == "RUNNING":
        print(f"{vm.name} is already running.")
        return
    if vm.status != "TERMINATED":
        raise RuntimeError(f"{vm.name} is {vm.status}; only a TERMINATED VM can be started safely.")
    print(f"Starting {vm.name}. Instance usage charges can apply.")
    call(["compute", "instances", "start", vm.name, "--project", project, "--zone", zone], timeout=600)


def provision(project: str, zone: str, name: str, disk_gb: int, hours: int) -> None:
    if describe(project, zone, name) is not None:
        raise RuntimeError(f"{name} already exists; refusing to overwrite or resize it.")
    startup = (
        "#!/bin/bash\n"
        "# Test VM only: automatically stop after the configured interval, including on restart.\n"
        f"systemd-run --unit=joshbox-test-stop --on-active={hours}h /usr/sbin/shutdown -h now "
        "|| /usr/sbin/shutdown -h +" + str(hours * 60) + "\n"
    )
    print(f"Creating {name} as g2-standard-12 Spot in {zone}, with {disk_gb} GB persistent boot disk.")
    print(f"Test VM automatically stops after {hours} hours each time it boots. Disk and IP charges may persist.")
    args = ["compute", "instances", "create", name, "--project", project, "--zone", zone,
            "--machine-type=g2-standard-12", "--image-family=ubuntu-2204-lts", "--image-project=ubuntu-os-cloud",
            "--boot-disk-size=" + str(disk_gb) + "GB", "--boot-disk-type=pd-balanced",
            "--provisioning-model=SPOT", "--instance-termination-action=STOP",
            "--maintenance-policy=TERMINATE", "--no-service-account",
            "--labels=app=joshbox,role=mobile-gpu,purpose=spot-test",
            "--tags=joshbox-spot-test", "--metadata=startup-script=" + startup]
    # G2 attaches its built-in L4 automatically; --accelerator is for vWS licensing, not necessary here.
    call(args, timeout=900)
    vm = inspect_one(project, zone, name)
    if not vm or not vm.meets_minimum or not vm.spot:
        raise RuntimeError("Created instance could not be validated as Spot with 24 GB VRAM and 48 GiB RAM.")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("action", choices=("inspect", "provision", "start", "stop", "ssh-check"), nargs="?", default="inspect")
    parser.add_argument("--project", default=os.environ.get("GCP_PROJECT_ID"))
    parser.add_argument("--zone", default=os.environ.get("GCP_ZONE", "us-central1-c"))
    parser.add_argument("--existing", default="joshbox-gcp")
    parser.add_argument("--spot", default="joshbox-spot-l4")
    parser.add_argument("--disk-gb", type=int, default=200)
    parser.add_argument("--max-hours", type=int, default=2)
    parser.add_argument("--target", choices=("existing", "spot"), help="For start, stop, and ssh-check")
    args = parser.parse_args()
    if not shutil.which("gcloud"):
        raise RuntimeError("Install Google Cloud CLI and authenticate with 'gcloud auth login' first.")
    if not re.fullmatch(r"[a-z][a-z0-9-]{3,61}[a-z0-9]", args.existing) or not re.fullmatch(r"[a-z][a-z0-9-]{3,61}[a-z0-9]", args.spot):
        raise RuntimeError("VM names must be valid Google Compute Engine resource names.")
    if not re.fullmatch(r"[a-z0-9-]+-[a-z]", args.zone):
        raise RuntimeError("Invalid GCP zone.")
    if not (120 <= args.disk_gb <= 500) or not (1 <= args.max_hours <= 8):
        raise RuntimeError("Use --disk-gb in 120..500 and --max-hours in 1..8.")
    project = args.project or project_from_config()
    print(f"GCP project: {project} | zone: {args.zone}")
    if args.action == "inspect":
        inspect_one(project, args.zone, args.existing)
        inspect_one(project, args.zone, args.spot)
        print("Read-only inspection complete. No instance was created or started.")
        return 0

    if args.action == "provision":
        existing = inspect_one(project, args.zone, args.existing)
        if existing and existing.meets_minimum:
            print(f"Reusing qualified existing GPU VM {existing.name}; no second VM created.")
            start_vm(project, args.zone, existing)
            return 0
        candidate = inspect_one(project, args.zone, args.spot)
        if candidate:
            if not candidate.meets_minimum:
                raise RuntimeError("A same-named Spot candidate exists but does not meet minimum requirements.")
            if not candidate.spot:
                raise RuntimeError("A same-named VM is not Spot; refusing to use it as a new Spot rental.")
            start_vm(project, args.zone, candidate)
        else:
            provision(project, args.zone, args.spot, args.disk_gb, args.max_hours)
        return 0

    if not args.target:
        raise RuntimeError("Specify --target existing or --target spot for this action.")
    name = args.existing if args.target == "existing" else args.spot
    vm = inspect_one(project, args.zone, name)
    if not vm:
        raise RuntimeError(f"{name} does not exist.")
    if args.action in ("start", "ssh-check") and not vm.meets_minimum:
        raise RuntimeError(f"{name} does not meet the requested GPU and RAM minimum.")
    if args.action == "start":
        start_vm(project, args.zone, vm)
    elif args.action == "stop":
        if vm.status == "RUNNING":
            print("IMPORTANT: Check that no GPU jobs are rendering or archiving before stopping.")
            call(["compute", "instances", "stop", vm.name, "--project", project, "--zone", args.zone], timeout=600)
        else:
            print("Instance is already stopped or not in a stoppable state; no change.")
    elif args.action == "ssh-check":
        if vm.status != "RUNNING":
            raise RuntimeError("Start the selected VM before attempting GPU checks.")
        # IAP tunnel means the CLI does not need direct public inbound SSH.
        command = "nvidia-smi --query-gpu=name,memory.total --format=csv,noheader && free -h && (curl -fsS --max-time 3 http://127.0.0.1:8080/healthz || echo 'JoshBox wrapper not ready')"
        print("Probing GPU, RAM and local wrapper health over IAP SSH (read-only).")
        result = call(["compute", "ssh", vm.name, "--project", project, "--zone", args.zone,
                       "--tunnel-through-iap", "--command", command], timeout=120)
        print(result or "No output received.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, ValueError, KeyError, json.JSONDecodeError) as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(2)
