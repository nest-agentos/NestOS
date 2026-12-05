"""Run under the repository temporary-process scope with KVM and tracefs access."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import tempfile
import time


def build_id(path):
    output = subprocess.check_output(["readelf", "-n", path], text=True)
    return re.search(r"Build ID: ([a-f0-9]+)", output)[1]


def initramfs(directory, agent):
    source = Path(__file__).with_name("guest-init.c")
    root = directory / "root"
    root.mkdir()
    for name in ("dev", "proc", "sys", "run"):
        (root / name).mkdir()
    subprocess.run(["musl-gcc", "-O2", "-static", source, "-o", root / "init"], check=True)
    shutil.copyfile(agent, root / "ntrace-agent")
    (root / "ntrace-agent").chmod(0o755)
    output = directory / "initramfs.cpio"
    with output.open("wb") as stream:
        subprocess.run(["cpio", "--quiet", "-o", "-H", "newc"], cwd=root, stdout=stream,
                       input="\n".join(str(path.relative_to(root)) for path in root.rglob("*")) + "\n",
                       text=True, check=True)
    return output


def startup(args, directory, console):
    initrd = initramfs(directory, args.agent)
    disk = directory / "disk.raw"
    with disk.open("wb") as stream:
        stream.truncate(8 * 1024 * 1024)
    vsock = directory / "vm.vsock"
    config = {
        "boot-source": {"kernel_image_path": str(args.kernel), "initrd_path": str(initrd),
                        "boot_args": "console=ttyS0 panic=1 reboot=k rdinit=/init"},
        "drives": [{"drive_id": "test", "path_on_host": str(disk),
                    "is_root_device": False, "is_read_only": True}],
        "machine-config": {"vcpu_count": 1, "mem_size_mib": 128},
        "vsock": {"guest_cid": 7, "uds_path": str(vsock)},
    }
    config_file = directory / "vm.json"
    config_file.write_text(json.dumps(config))
    vm = subprocess.Popen([args.firecracker, "--no-api", "--config-file", config_file],
                          stdout=console, stderr=subprocess.STDOUT)
    return vm, vsock


def doctor(command, target, env_check):
    deadline = time.monotonic() + 25
    while True:
        env_check()
        result = subprocess.run([*command, "doctor", *target], capture_output=True, text=True, timeout=10)
        if result.returncode == 0:
            return
        if time.monotonic() >= deadline:
            raise RuntimeError(result.stdout + result.stderr)
        time.sleep(0.25)


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


def verify(args, directory):
    runtime, store = directory / "runtime", directory / "store"
    daemon = subprocess.Popen([args.daemon, "--runtime", runtime, "--store", store, "--host-proc", args.host_proc])
    try:
        with (directory / "console.log").open("wb") as console:
            vm, vsock = startup(args, directory, console)
            try:
                record(args, runtime, store, vm, vsock, daemon)
            finally:
                stop(vm)
    finally:
        stop(daemon)


def host_pid(proc, local_pid):
    if proc == Path("/proc"):
        return local_pid
    namespace = os.readlink(f"/proc/{local_pid}/ns/pid")
    for entry in proc.iterdir():
        if not entry.name.isdecimal():
            continue
        try:
            if os.readlink(entry / "ns/pid") != namespace:
                continue
            status = (entry / "status").read_text()
            ids = re.search(r"^NSpid:[ \t]*(.*)$", status, re.MULTILINE)[1].split()
            if int(ids[-1]) == local_pid:
                return int(entry.name)
        except (PermissionError, FileNotFoundError, ProcessLookupError):
            continue
    raise RuntimeError("Firecracker PID missing in host procfs")


def record(args, runtime, store, vm, vsock, daemon):
    command = [str(args.cli), "--control", str(runtime / "control.sock")]

    def env_check():
        assert vm.poll() is None, f"Firecracker exited with {vm.returncode}"
        assert daemon.poll() is None, f"ntraced exited with {daemon.returncode}"

    target = ["--pid", str(host_pid(args.host_proc, vm.pid)), "--vsock", str(vsock), "--mode", args.mode,
              "--guest-build-id", build_id(args.kernel), "--vmm-build-id", build_id(args.firecracker)]
    doctor(command, target, env_check)
    for option in ("--guest-build-id", "--vmm-build-id"):
        wrong_id = target.copy()
        wrong_id[wrong_id.index(option) + 1] = "00000000"
        failure = subprocess.run([*command, "doctor", *wrong_id], capture_output=True, text=True, timeout=10)
        assert failure.returncode == 5 and "BUILD_ID_MISMATCH" in failure.stdout, failure
    result = subprocess.run([*command, "cross", *target, "--duration", "2s"],
                            capture_output=True, text=True, timeout=20)
    directory = Path(json.loads(result.stdout)["directory"])
    summary_path = directory / "summary.json"
    if args.artifacts:
        shutil.copytree(directory, args.artifacts / args.mode)
    assert result.returncode == 0, result.stdout + result.stderr
    summary = json.loads(summary_path.read_text())
    print(json.dumps(summary), flush=True)
    for layer in ("guest", "kvm", "vmm"):
        assert summary[f"{layer}_events"] > 0, summary
    if args.mode == "instrumented":
        assert summary["complete_requests"] > 0, summary
    timeline = subprocess.check_output([*command, "export", directory], text=True, timeout=10)
    assert {row["cat"] for row in json.loads(timeline)["traceEvents"]} == {"guest", "kvm", "vmm"}
    assert_clean()
    verify_cancel(command, target, store)
    assert_clean()
    print("verified build ID rejection, Perfetto export, cancellation and cleanup", flush=True)


def verify_cancel(command, target, store):
    before = set(store.iterdir())
    client = subprocess.Popen([*command, "cross", *target, "--duration", "15s"], stdout=subprocess.DEVNULL)
    try:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            pending = set(store.iterdir()) - before
            if pending:
                directory = pending.pop()
                if (directory / "clock-before.json").exists():
                    break
            time.sleep(0.05)
        else:
            raise RuntimeError("cancel test did not reach recording")
        client.send_signal(signal.SIGINT)
        client.wait(timeout=5)
        deadline = time.monotonic() + 10
        outcome_path = directory / "outcome.json"
        while not outcome_path.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        outcome = json.loads(outcome_path.read_text())
        assert outcome["status"] == "partial" and "disconnected" in outcome["message"], outcome
    finally:
        stop(client)


def assert_clean():
    instances = Path("/sys/kernel/tracing/instances")
    assert not [path for path in instances.iterdir() if path.name.startswith("ntrace_")]
    assert "p:ntrace_" not in Path("/sys/kernel/tracing/dynamic_events").read_text()


def main():
    parser = argparse.ArgumentParser()
    for arg in ("cli", "daemon", "agent", "firecracker", "kernel"):
        parser.add_argument(f"--{arg}", type=lambda path: Path(path).resolve(), required=True)
    parser.add_argument("--artifacts", type=Path)
    parser.add_argument("--host-proc", type=Path, default=Path("/proc"))
    parser.add_argument("--mode", choices=("standard", "instrumented"), default="instrumented")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="ntrace-smoke-", dir="/tmp") as name:
        directory = Path(name)
        try:
            verify(args, directory)
        except Exception:
            console = directory / "console.log"
            if console.exists():
                print(console.read_text(errors="replace")[-12000:], flush=True)
            raise


if __name__ == "__main__":
    main()
