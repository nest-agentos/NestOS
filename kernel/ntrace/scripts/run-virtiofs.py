#!/usr/bin/env python3
"""Run the isolated virtio-fs capture from a TOML configuration file."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import tomllib
import uuid

from virtiofs_calls import render

REPO = Path(__file__).resolve().parents[3]
COMMON_PATHS = ("cli", "daemon", "agent", "kernel", "virtiofsd", "rootfs")
VMM_PATHS = {"firecracker": ("server", "firecracker", "jailer"), "qemu": ("qemu", "firmware")}
VMM_SCRIPTS = {"firecracker": "scoped-fc-server-virtiofs.sh", "qemu": "scoped-qemu-virtiofs.sh"}
VM_OPTIONS = ("vmm", "vcpus", "memory_mib", "mount_target", "cache", "read_only")
QEMU_OPTIONS = ("guest_cid", "gdb")
CAPTURE_OPTIONS = ("duration", "iterations", "output_dir")


def read_config(path):
    with path.open("rb") as stream:
        config = tomllib.load(stream)
    reject_unknown(config, ("paths", "vm", "capture"), "TOML root")
    vmm = vmm_for(config)
    vm_keys = VM_OPTIONS + (QEMU_OPTIONS if vmm == "qemu" else ())
    for section, keys in (("paths", COMMON_PATHS + VMM_PATHS[vmm]), ("vm", vm_keys), ("capture", CAPTURE_OPTIONS)):
        reject_unknown(config.get(section, {}), keys, section)
    return config


def vmm_for(config):
    vm = config.get("vm", {})
    name = vm.get("vmm", "firecracker") if isinstance(vm, dict) else None
    if not isinstance(name, str) or name not in VMM_PATHS:
        raise ValueError("vm.vmm must be firecracker or qemu")
    return name


def reject_unknown(section, keys, label):
    if not isinstance(section, dict):
        raise ValueError(f"{label} must be a TOML table")
    unknown = section.keys() - set(keys)
    if unknown:
        raise ValueError(f"{label}: unknown keys {', '.join(sorted(unknown))}")


def resolve(value, name):
    if not isinstance(value, str) or not value:
        raise ValueError(f"{name} must be a path string")
    return (REPO / Path(value).expanduser()).resolve()


def command_for(config, artifacts):
    vmm = vmm_for(config)
    command = [str(REPO / "kernel/ntrace/tests" / VMM_SCRIPTS[vmm])]
    for name in COMMON_PATHS + VMM_PATHS[vmm]:
        path = resolve(config.get("paths", {}).get(name), f"paths.{name}")
        command.extend([f"--{name}", str(path)])
    for section in ("vm", "capture"):
        for name, value in config.get(section, {}).items():
            if name in ("output_dir", "vmm"):
                continue
            if name in ("read_only", "gdb"):
                if type(value) is not bool:
                    raise ValueError(f"vm.{name} must be a boolean")
                if value:
                    command.append("--" + name.replace("_", "-"))
                continue
            command.extend(["--" + name.replace("_", "-"), str(value)])
    return [*command, "--artifacts", str(artifacts)]


def run(config):
    output = resolve(config.get("capture", {}).get("output_dir", "kernel/ntrace/target/trace-runs"),
                     "capture.output_dir")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    artifacts = output / f"virtiofs-{vmm_for(config)}-{stamp}-{uuid.uuid4().hex[:8]}"
    command = command_for(config, artifacts)
    output.mkdir(parents=True, exist_ok=True)
    sudo = ["sudo"] if os.getuid() else []
    result = subprocess.run([*sudo, *command], text=True, capture_output=True)
    if artifacts.exists() and sudo:
        uid, gid = os.getuid(), os.getgid()
        subprocess.run(["sudo", "chown", "-hR", "--", f"{uid}:{gid}", artifacts], check=True)
    artifacts.mkdir(mode=0o700, exist_ok=True)
    write_receipt(artifacts, result)
    print(f"证据目录 {artifacts}", flush=True)
    startup = "qemu-launch.json" if vmm_for(config) == "qemu" else "lifecycle.json"
    if (artifacts / startup).is_file() and (artifacts / "trace/fuse-requests.json").is_file():
        report = artifacts / "call-flow.md"
        report.write_text(render(artifacts))
        print(f"调用报告 {report}", flush=True)
    return result.returncode


def write_receipt(artifacts, result):
    try:
        receipt = json.loads(result.stdout)
    except json.JSONDecodeError:
        receipt = {"stdout": result.stdout}
    receipt.update({"exit_code": result.returncode, "stderr": result.stderr})
    (artifacts / "scope.json").write_text(json.dumps(receipt, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description="Run a configured NTrace virtio-fs capture using Firecracker or QEMU")
    parser.add_argument("config", type=Path)
    args = parser.parse_args()
    try:
        return run(read_config(args.config))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
