"""Exercise the real fc-server lifecycle and trace a disposable virtio-fs export."""
import argparse
from datetime import datetime
import json
import os
import re
from pathlib import Path
import secrets
import shlex
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request

from microvm import build_id, stop

PORT = 19090


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n")


def parse_limit(minimum, maximum):
    def convert(text):
        value = int(text)
        if not minimum <= value <= maximum:
            raise argparse.ArgumentTypeError(f"expected {minimum}–{maximum}, got {value}")
        return value
    return convert


def mount_target(text):
    if (not re.fullmatch(r"/(workspace|home)/[a-zA-Z0-9/_.-]+", text)
            or any(part in ("", ".", "..") for part in text.split("/")[1:])):
        raise argparse.ArgumentTypeError("expected a canonical path below /workspace or /home")
    return text


def command(*args, **kwargs):
    return subprocess.run(args, check=True, text=True, capture_output=True, timeout=40, **kwargs).stdout


def patch_rootfs(image, agent, directory):
    rootfs = directory / "root.ext4"
    command("cp", "--reflink=auto", "--sparse=always", image, rootfs)
    rootfs.chmod(0o600)
    binary = directory / "agent"
    command("strip", "-o", binary, agent)
    unit = directory / "ntrace-agent.service"
    unit.write_text(
        "[Unit]\nAfter=local-fs.target\n"
        "[Service]\nExecStart=/usr/local/bin/ntrace-agent\n"
        "Restart=on-failure\n[Install]\nWantedBy=multi-user.target\n"
    )
    script = directory / "debugfs.cmd"
    workload = Path(__file__).with_name("virtiofs_guest_workload.py").resolve()
    script.write_text(
        f"write {workload} /usr/local/bin/ntrace-virtiofs-workload.py\n"
        f"write {binary} /usr/local/bin/ntrace-agent\n"
        f"write {unit} /etc/systemd/system/ntrace-agent.service\n"
        "symlink /etc/systemd/system/multi-user.target.wants/ntrace-agent.service "
        "/etc/systemd/system/ntrace-agent.service\n"
    )
    command("/usr/sbin/debugfs", "-w", "-f", script, rootfs)
    return rootfs


def configuration(args, fixture, port):
    source = fixture / "source"
    source.mkdir(mode=0o777)
    source.chmod(0o777)
    (source / "seed").write_text("ntrace-fixture")
    rootfs = patch_rootfs(args.rootfs, args.agent, fixture)
    kernel = fixture / "vmlinux"
    (fixture / "state").mkdir(mode=0o700)
    shutil.copyfile(args.kernel, kernel)
    jailer = fixture / "jailer-with-console"
    console = args.artifacts / "guest-console.log"
    argv = args.artifacts / "jailer-argv.bin"
    jailer.write_text(
        f'#!/bin/sh\nprintf "%s\\0" "$@" >{shlex.quote(str(argv))}\n'
        f'exec {shlex.quote(str(args.jailer))} "$@" >{shlex.quote(str(console))}\n'
    )
    jailer.chmod(0o700)
    config = fixture / "config.toml"
    config.write_text(f'''
listen = "127.0.0.1:{port}"
api_key_env = "FIRECRACKER_API_KEY"
jailer = "{jailer}"
firecracker = {json.dumps(str(args.firecracker))}
virtiofsd = {json.dumps(str(args.virtiofsd))}
state_dir = "{fixture}/state"
uid_base = 230000
max_vms = 1
[profiles.trace]
kernel = "{kernel}"
rootfs = "{rootfs}"
vcpus = {args.vcpus}
memory_mib = {args.memory_mib}
max_lifetime_secs = 180
startup_timeout_secs = 30
max_connections = 2
ports = [7000, {PORT}]
bindings = ["project"]
[bindings.project]
source = "{source}"
target = "{args.mount_target}"
read_only = {str(args.read_only).lower()}
backend = "virtiofs"
cache = "{args.cache}"
''')
    config.chmod(0o600)
    shutil.copyfile(config, args.artifacts / "fc-server.toml")
    return config


def request(address, key, method, path, body=None):
    headers = {"Authorization": f"Bearer {key}"}
    data = json.dumps(body).encode() if body is not None else None
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(address + path, data, headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=40) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"{method} {path}: HTTP {error.code} {error.read(1024).decode()}") from error


def until(check, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.1)
    raise RuntimeError(f"timed out waiting for {check.__name__}")


def ready(server, address, key):
    if server.poll() is not None:
        raise RuntimeError(f"fc-server exited {server.returncode}")
    try:
        return request(address, key, "GET", "/v1/health")
    except urllib.error.URLError:
        return None


def group_pid(group, vm, executable, proc):
    pids = Path(f"/sys/fs/cgroup/{group}/{vm}/cgroup.procs").read_text().split()
    depth = len(next(line for line in (proc / "self/status").read_text().splitlines()
                     if line.startswith("NSpid:")).split()) - 1
    candidates = []
    for status in proc.glob("[0-9]*/status"):
        try:
            ids = next(line for line in status.read_text().splitlines() if line.startswith("NSpid:")).split()[1:]
            if len(ids) < depth or ids[depth - 1] not in pids:
                continue
            actual = Path(os.readlink(status.parent / "exe"))
            if actual.name == executable:
                threads = len(list((status.parent / "task").iterdir()))
                candidates.append((threads, int(status.parent.name)))
        except (FileNotFoundError, ProcessLookupError, PermissionError, StopIteration):
            continue
    if not candidates:
        raise RuntimeError(f"no {executable} in the fixture cgroup")
    return max(candidates)[1]


def guest(args, address, vm, env, script):
    result = subprocess.run([args.server, "connect", address, vm, "7000"],
                            input=script + "\nexit\n", capture_output=True, text=True,
                            env=env, timeout=15)
    return result.stdout if result.returncode == 0 else ""


def vmm_config(socket_path):
    return json.loads(command("curl", "--disable", "--fail", "--silent", "--show-error",
                              "--max-time", "3", "--unix-socket", socket_path,
                              "http://localhost/vm/config"))


def trace_args(args, fixture, jail, vm):
    vmm = group_pid("nestos-firecracker", vm, args.firecracker.name, args.host_proc)
    backend = group_pid("nestos-firecracker-fs", vm, "virtiofsd", args.host_proc)
    write_json(args.artifacts / "firecracker-argv.json", proc_argv(args.host_proc / str(vmm) / "cmdline"))
    write_json(args.artifacts / "virtiofsd-argv.json", proc_argv(args.host_proc / str(backend) / "cmdline"))
    command = [args.cli, "--control", fixture / "runtime/control.sock"]
    target = [
        "--device", "virtio-fs", "--pid", str(vmm), "--vsock", jail / "vsock.sock",
        "--guest-build-id", build_id(args.kernel), "--vmm-build-id", build_id(args.firecracker),
        "--backend-pid", str(backend), "--backend-build-id", build_id(args.virtiofsd),
    ]
    return command, target


def proc_argv(path):
    return [os.fsdecode(field) for field in path.read_bytes().split(b"\0") if field]


def workload(args, fixture, invoke_guest):
    mode = "ro" if args.read_only else "rw"
    script = shlex.join([
        "python3", "/usr/local/bin/ntrace-virtiofs-workload.py",
        args.mount_target, mode, str(args.iterations),
    ])
    output = invoke_guest(script)
    records = (line for line in output.splitlines() if line.startswith("{"))
    with (args.artifacts / "guest-user-calls.jsonl").open("w") as stream:
        for line in records:
            stream.write(json.dumps(json.loads(line)) + "\n")
    assert "NTRACE_IO_OK" in output, "Guest workload did not complete"
    if not args.read_only:
        assert (fixture / "source/result").read_text() == f"trace-{args.iterations}"


def capture(args, fixture, jail, address, env, vm):
    cli, target = trace_args(args, fixture, jail, vm)
    capture_session(args, fixture, cli, target, lambda script: guest(args, address, vm, env, script))


def capture_session(args, fixture, cli, target, invoke_guest):
    doctor = subprocess.run([*cli, "doctor", *target], capture_output=True, text=True, timeout=20)
    (args.artifacts / "doctor.json").write_text(doctor.stdout)
    doctor.check_returncode()
    output_path = args.artifacts / "capture-outcome.json"
    with output_path.open("w") as output:
        client = subprocess.Popen([*cli, "cross", *target, "--duration", str(args.duration)], stdout=output)
        try:
            workload_result = record_workload(args, fixture, invoke_guest, client)
            code = client.wait(timeout=args.duration + 15)
        finally:
            stop(client)
    outcome = json.loads(output_path.read_text())
    path = Path(outcome["directory"])
    shutil.copytree(path, args.artifacts / "trace")
    verify_capture(args, path, code, outcome, workload_result)


def record_workload(args, fixture, invoke_guest, client):
    def ready():
        if client.poll() is not None:
            raise RuntimeError("ntrace cross ended before the capture window started")
        return list((fixture / "store").glob("*/recording.json"))
    try:
        until(ready, 10)
        start = time.monotonic_ns()
        workload(args, fixture, invoke_guest)
        workload_result = {"started_ns": start, "stopped_ns": time.monotonic_ns(), "status": "completed"}
    except (AssertionError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        workload_result = {"status": "failed", "message": str(error)}
    write_json(args.artifacts / "workload.json", workload_result)
    return workload_result


def verify_capture(args, path, code, outcome, workload_result):
    assert code == 0, outcome
    summary = json.loads((path / "summary.json").read_text())
    assert summary["guest_fuse_requests"] > 0 and summary["backend_events"] > 0, summary
    assert workload_result["status"] == "completed", workload_result
    window = json.loads((path / "window.json").read_text())
    assert workload_result["stopped_ns"] <= window["host_stop_ns"], (
        f"workload exceeded the {args.duration}s capture window; increase duration or reduce iterations"
    )
    print(json.dumps(summary), flush=True)


def exercise(args, fixture, address, key, env, vm):
    spec = {"id": vm, "profile": "trace", "directories": ["project"]}
    before = wall_anchor()
    started = time.monotonic_ns()
    create = request(address, key, "POST", "/v1/vms", spec)
    jail = fixture / "state" / args.firecracker.name / vm / "root"
    (args.artifacts / "vm.json").write_text(json.dumps({
        "vm_id": vm, "host_create_start_ns": started, "host_create_end_ns": time.monotonic_ns(),
        "response": create,
    }))
    try:
        config = vmm_config(jail / "api.sock")
        assert any(device["tag"] == "project" for device in config["fs"]), config
        write_json(args.artifacts / "vmm-config.json", config)
        write_json(args.artifacts / "vmm-fs.json", config["fs"])
        write_json(args.artifacts / "machine.json", json.loads((jail / "machine.json").read_text()))
        argv = args.artifacts / "jailer-argv.bin"
        write_json(args.artifacts / "jailer-argv.json", [str(args.jailer), *proc_argv(argv)])
        argv.unlink()
        def mounted():
            script = ("uname -r; findmnt -n -t virtiofs -o SOURCE,FSTYPE,OPTIONS --target "
                      + shlex.quote(args.mount_target))

            output = guest(args, address, vm, env, script)
            return output if "project virtiofs" in " ".join(output.split()) else None
        got = until(mounted, 45)
        (args.artifacts / "guest-mount.txt").write_text(got)
        mount_mode = "ro" if args.read_only else "rw"
        assert any(mount_mode in line.split()[-1].split(",") for line in got.splitlines() if line.strip()), got
        cmdline = guest(args, address, vm, env, "cat /proc/cmdline").strip()
        assert f"nestos.virtiofs=project:{args.mount_target}:{mount_mode}" in cmdline, cmdline
        (args.artifacts / "guest-cmdline.txt").write_text(cmdline + "\n")
        capture(args, fixture, jail, address, env, vm)
        lifecycle(args.artifacts, vm, before)
    finally:
        deleted = request(address, key, "DELETE", f"/v1/vms/{vm}")
        (args.artifacts / "shutdown.json").write_text(json.dumps(deleted))
    assert deleted["mode"] == "guest-shutdown", deleted


def lifecycle(artifacts, vm, before):
    server = []
    for line in (artifacts / "fc-server.jsonl").read_text().splitlines():
        if not line.startswith("{"):
            continue
        event = json.loads(line)
        if any(span.get("vm_id") == vm for span in event.get("spans", [])):
            if event["fields"].get("stage") == "backend_listening":
                server.append(event)
    assert any(event["fields"]["result"] == "success" for event in server), server
    vmm = [line for line in (artifacts / "guest-console.log").read_text(errors="replace").splitlines()
           if "virtio-fs id=project stage=" in line and "result=ok" in line]
    assert any("stage=connect " in line for line in vmm), vmm
    assert any("stage=activate " in line for line in vmm), vmm
    stages = [(event["timestamp"], "fc-server", event["fields"]["stage"]) for event in server]
    for line in vmm:
        stage = line.partition("stage=")[2].partition(" ")[0]
        stages.append((line.partition(" ")[0], "Firecracker startup", stage))
    after = wall_anchor()
    drift = abs(before["offset_ns"] - after["offset_ns"])
    (artifacts / "lifecycle.json").write_text(json.dumps({
        "fc_server": server, "vmm": vmm, "wall_clock_anchors": [before, after],
        "observed_offset_delta_ns": drift,
    }, indent=2))
    assert drift < 5_000_000, "wall clock changed during the fixture"
    merge_timeline(artifacts, stages, before["offset_ns"])


def wall_anchor():
    start = time.monotonic_ns()
    realtime = time.time_ns()
    end = time.monotonic_ns()
    return {"offset_ns": realtime - (start + end) // 2, "sample_interval_ns": end - start}


def merge_timeline(artifacts, stages, offset):
    session = artifacts / "trace"
    timeline = json.loads((session / "timeline.perfetto.json").read_text())
    with (session / "events.jsonl").open() as stream:
        times = (json.loads(line)[1]["host_timestamp_ns"] for line in stream)
        origin = min(timestamp for timestamp in times if timestamp is not None)
    mapped = [(round(datetime.fromisoformat(stamp).timestamp() * 1e9) - offset, layer, name)
              for stamp, layer, name in stages]
    start = min(origin, *(timestamp for timestamp, _, _ in mapped))
    for event in timeline["traceEvents"]:
        event["ts"] += (origin - start) / 1000
    for timestamp, layer, name in mapped:
        timeline["traceEvents"].append({
            "name": name, "cat": layer, "ph": "i", "s": "t", "ts": (timestamp - start) / 1000,
            "pid": 5 if layer == "fc-server" else 6, "tid": 0,
            "args": {"clock": "host wall clock mapped to monotonic"},
        })
    (artifacts / "passthrough.perfetto.json").write_text(json.dumps(timeline))



def run(args, fixture):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    address = f"http://127.0.0.1:{port}"
    key = secrets.token_hex(32)
    env = {**os.environ, "FIRECRACKER_API_KEY": key}
    vm = "ntrace-fs-" + secrets.token_hex(4)
    config = configuration(args, fixture, port)
    with (args.artifacts / "fc-server.jsonl").open("w") as log:
        server = subprocess.Popen([args.server, "serve", config], env=env, stderr=log, stdout=log)
        daemon = subprocess.Popen([args.daemon, "--runtime", fixture / "runtime", "--store",
                                   fixture / "store", "--host-proc", args.host_proc])
        try:
            until(lambda: ready(server, address, key), 15)
            exercise(args, fixture, address, key, env, vm)
        finally:
            stop(daemon)
            stop(server)
    for parent in ("nestos-firecracker", "nestos-firecracker-fs"):
        group = Path("/sys/fs/cgroup") / parent / vm
        assert not group.exists() or not (group / "cgroup.procs").read_text().strip(), group


def runtime_options(parser):
    parser.add_argument("--duration", type=parse_limit(1, 60), default=5)
    parser.add_argument("--iterations", type=parse_limit(1, 120), default=25)
    parser.add_argument("--vcpus", type=parse_limit(1, 32), default=1)
    parser.add_argument("--memory-mib", type=parse_limit(128, 4096), default=512)
    parser.add_argument("--cache", choices=("never", "auto"), default="never")
    parser.add_argument("--mount-target", type=mount_target, default="/workspace/project")
    parser.add_argument("--read-only", action="store_true")


def main():
    parser = argparse.ArgumentParser()
    for arg in ("cli", "daemon", "agent", "kernel", "server", "jailer", "firecracker", "virtiofsd",
                "rootfs", "artifacts"):
        parser.add_argument(f"--{arg}", type=lambda name: Path(name).resolve(), required=True)
    runtime_options(parser)
    parser.add_argument("--host-proc", type=Path, default=Path("/proc"))
    args = parser.parse_args()
    args.artifacts.mkdir(mode=0o700)
    for name in ("cli", "daemon", "agent", "kernel", "server", "jailer", "firecracker", "virtiofsd", "rootfs"):
        if not (path := getattr(args, name)).is_file():
            parser.error(f"--{name}: file unavailable at {path}")
    with tempfile.TemporaryDirectory(prefix="ntrace-fs-", dir="/var/lib") as path:
        try:
            run(args, Path(path))
        except subprocess.CalledProcessError as error:
            raise RuntimeError(f"fixture command failed: {error.stdout} {error.stderr}") from error


if __name__ == "__main__":
    main()
