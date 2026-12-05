"""Run the virtio-fs fixture with QEMU/KVM and native vsock."""
import argparse
from contextlib import ExitStack
import json
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time

from fc_server_virtiofs import (build_id, capture_session, command, patch_rootfs, runtime_options, stop,
                               until, write_json)

TRACE_EVENTS = ("vhost_dev_start_in", "vhost_dev_start_out", "vhost_virtqueue_start_in",
                "vhost_virtqueue_start_out", "vhost_user_write", "vhost_user_read")


def qmp(path, execute, arguments=None):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(5)
        sock.connect(str(path))
        with sock.makefile("rwb") as stream:
            if "QMP" not in json.loads(stream.readline(16384)):
                raise RuntimeError("invalid QMP greeting")
            qmp_exchange(stream, 1, "qmp_capabilities", None)
            return qmp_exchange(stream, 2, execute, arguments)


def qmp_exchange(stream, identifier, execute, arguments):
    request = {"execute": execute, "id": identifier}
    if arguments is not None:
        request["arguments"] = arguments
    stream.write((json.dumps(request) + "\n").encode())
    stream.flush()
    for _ in range(64):
        reply = json.loads(stream.readline(16384))
        if reply.get("id") == identifier:
            if "error" in reply:
                raise RuntimeError(f"QMP {execute}: {reply['error']}")
            return reply["return"]
    raise RuntimeError(f"QMP did not reply to {execute}")


def socket_ready(path, process):
    if process.poll() is not None:
        raise RuntimeError(f"{process.args[0]} exited with status {process.returncode}")
    return path.is_socket()


def guest_command(cid, script):
    with socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM) as sock:
        sock.settimeout(10)
        sock.connect((cid, 7000))
        sock.sendall((script + "\nexit\n").encode())
        data = bytearray()
        while len(data) < 1024 * 1024 and (chunk := sock.recv(16384)):
            data.extend(chunk)
        if len(data) >= 1024 * 1024:
            raise RuntimeError("Guest command output exceeded limit")
        return data.decode(errors="replace")


def wait_mount(invoke_guest, args):
    def attempt():
        try:
            output = invoke_guest(f"uname -r; findmnt -n -t virtiofs -o SOURCE,FSTYPE,OPTIONS --target {args.mount_target}")
        except (OSError, TimeoutError):
            return None
        return output if "project virtiofs" in " ".join(output.split()) else None
    return until(attempt, 45)


def daemon_pid(parent, executable):
    children = set()
    for task in Path(f"/proc/{parent}/task").glob("*/children"):
        try:
            children.update(map(int, task.read_text().split()))
        except ProcessLookupError:
            continue
    candidates = []
    for pid in children | {parent}:
        base = Path(f"/proc/{pid}")
        try:
            if (base / "exe").resolve(strict=True) == executable:
                candidates.append((len(list((base / "task").iterdir())), pid))
        except (FileNotFoundError, ProcessLookupError):
            continue
    return max(candidates)[1] if candidates else None


def host_pid(proc, local_pid):
    namespace = Path(f"/proc/{local_pid}/ns/pid").stat().st_ino
    own_status = (proc / "self/status").read_text()
    depth = len(next(line.split()[1:] for line in own_status.splitlines() if line.startswith("NSpid:")))
    for status in proc.glob("[0-9]*/status"):
        try:
            if (status.parent / "ns/pid").stat().st_ino != namespace:
                continue
            ids = next(line.split()[1:] for line in status.read_text().splitlines() if line.startswith("NSpid:"))
            if len(ids) >= depth and int(ids[depth - 1]) == local_pid:
                return int(status.parent.name)
        except (FileNotFoundError, ProcessLookupError, StopIteration, PermissionError):
            continue
    raise RuntimeError(f"no Host PID for fixture PID {local_pid}")


def qemu_command(args, fixture, rootfs, cid):
    mode = "ro" if args.read_only else "rw"
    boot = (f"console=ttyS0 root=/dev/vda rw reboot=k panic=1 init=/sbin/init "
            f"nestos.virtiofs=project:{args.mount_target}:{mode}")
    if args.gdb:
        boot += " nokaslr"
    events = fixture / "qemu-events"
    events.write_text("\n".join(TRACE_EVENTS) + "\n")
    disk = json.dumps({"driver": "raw", "node-name": "root",
                       "file": {"driver": "file", "filename": str(rootfs)}})
    result = [
        str(args.qemu), "-L", str(args.firmware), "-name", "ntrace-qemu",
        "-machine", "q35,accel=kvm,memory-backend=ram", "-cpu", "host",
        "-m", str(args.memory_mib), "-smp", str(args.vcpus),
        "-object", f"memory-backend-memfd,id=ram,share=on,size={args.memory_mib}M",
        "-kernel", str(args.kernel), "-append", boot, "-blockdev", disk,
        "-device", "virtio-blk-pci,drive=root", "-device", f"vhost-vsock-pci,id=ntrace-vsock,guest-cid={cid}",
        "-chardev", f"socket,id=fs,path={fixture / 'fs.sock'}",
        "-device", "vhost-user-fs-pci,chardev=fs,tag=project",
        "-qmp", f"unix:{fixture / 'qmp.sock'},server=on,wait=off",
        "-display", "none", "-monitor", "none", "-serial", "stdio", "-nic", "none",
        "-no-reboot", "-trace", f"events={events}", "-D", str(args.artifacts / "qemu-trace.log"),
    ]
    if args.gdb:
        result += ["-chardev", f"socket,path={fixture / 'gdb.sock'},server=on,wait=off,id=gdb0", "-gdb", "chardev:gdb0"]
    return result


def qemu_backend(args, fixture):
    source = fixture / "source"
    source.mkdir(mode=0o777)
    source.chmod(0o777)
    (source / "seed").write_text("ntrace-fixture")
    result = [str(args.virtiofsd), "--socket-path", str(fixture / "fs.sock"), "--shared-dir", str(source),
              "--sandbox", "namespace", "--seccomp", "kill", "--inode-file-handles=never",
              "--thread-pool-size", "4", "--modcaps=-mknod", "--cache", args.cache]
    if args.read_only:
        result.append("--readonly")
    return result


def spawn(stack, argv, log):
    work = stack.enter_context(log.open("wb"))
    process = subprocess.Popen(argv, stdout=work, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
    stack.callback(stop, process)
    return process


def shutdown(args, vm, qmp_path):
    if vm.poll() is None:
        try:
            qmp(qmp_path, "system_powerdown")
            vm.wait(timeout=12)
            receipt = {"mode": "guest-shutdown", "exit_code": vm.returncode}
        except (OSError, subprocess.TimeoutExpired, RuntimeError):
            stop(vm)
            receipt = {"mode": "supervisor-stop", "exit_code": vm.returncode}
    else:
        receipt = {"mode": "already-exited", "exit_code": vm.returncode}
    write_json(args.artifacts / "shutdown.json", receipt)


def target_args(args, fixture, vm, backend, cid):
    return ["--device", "virtio-fs", "--vmm", "qemu", "--pid", str(host_pid(args.host_proc, vm.pid)),
            "--qmp", fixture / "qmp.sock", "--guest-cid", str(cid),
            "--guest-build-id", build_id(args.kernel), "--vmm-build-id", build_id(args.qemu),
            "--backend-pid", str(host_pid(args.host_proc, backend)), "--backend-build-id", build_id(args.virtiofsd)]


def gdb_probe(args, fixture):
    if args.gdb:
        path = fixture / "gdb.sock"
        result = command("gdb", "-nx", "-batch", "-se", args.kernel, "-ex", f"target remote {path}",
                         "-ex", "info registers rip", "-ex", "info symbol $rip", "-ex", "detach")
        (args.artifacts / "gdb-probe.txt").write_text(result)


def exercise(args, fixture, vm, fs, cid):
    qmp_path = fixture / "qmp.sock"
    until(lambda: socket_ready(qmp_path, vm), 10)
    write_json(args.artifacts / "qmp-status.json", qmp(qmp_path, "query-status"))
    invoke_guest = lambda script: guest_command(cid, script)
    mounted = wait_mount(invoke_guest, args)
    mode = "ro" if args.read_only else "rw"
    assert any(mode in line.split()[-1].split(",") for line in mounted.splitlines() if line.strip()), mounted
    (args.artifacts / "guest-mount.txt").write_text(mounted)
    cmdline = invoke_guest("cat /proc/cmdline").strip()
    assert f"nestos.virtiofs=project:{args.mount_target}:{mode}" in cmdline, cmdline
    (args.artifacts / "guest-cmdline.txt").write_text(cmdline + "\n")
    backend = until(lambda: daemon_pid(fs.pid, args.virtiofsd), 5)
    cli = [args.cli, "--control", fixture / "runtime/control.sock"]
    capture_session(args, fixture, cli, target_args(args, fixture, vm, backend, cid), invoke_guest)
    gdb_probe(args, fixture)


def run(args, fixture):
    rootfs = patch_rootfs(args.rootfs, args.agent, fixture)
    cid = args.guest_cid if args.guest_cid else 65536 + secrets.randbelow(1 << 24)
    qemu = qemu_command(args, fixture, rootfs, cid)
    backend = qemu_backend(args, fixture)
    args.artifacts.joinpath("qemu-trace.log").touch()
    write_json(args.artifacts / "qemu-launch.json", {
        "argv": qemu, "guest_cid": cid, "vcpus": args.vcpus, "memory_mib": args.memory_mib,
        "mount_target": args.mount_target, "read_only": args.read_only, "cache": args.cache,
    })
    write_json(args.artifacts / "virtiofsd-argv.json", backend)
    with ExitStack() as stack:
        fs = spawn(stack, backend, args.artifacts / "virtiofsd.log")
        until(lambda: socket_ready(fixture / "fs.sock", fs), 10)
        spawn(stack, [args.daemon, "--runtime", fixture / "runtime", "--store", fixture / "store",
                      "--host-proc", args.host_proc], args.artifacts / "ntraced.log")
        vm = spawn(stack, qemu, args.artifacts / "guest-console.log")
        try:
            exercise(args, fixture, vm, fs, cid)
        finally:
            shutdown(args, vm, fixture / "qmp.sock")


def main():
    parser = argparse.ArgumentParser()
    for key in ("cli", "daemon", "agent", "kernel", "qemu", "firmware", "virtiofsd", "rootfs", "artifacts"):
        parser.add_argument(f"--{key}", type=lambda value: Path(value).resolve(), required=True)
    parser.add_argument("--host-proc", type=Path, required=True)
    parser.add_argument("--guest-cid", type=int)
    parser.add_argument("--gdb", action="store_true")
    runtime_options(parser)
    args = parser.parse_args()
    if args.guest_cid is not None and not 3 <= args.guest_cid < (1 << 32) - 1:
        parser.error("--guest-cid must be a non-reserved 32-bit vsock CID")
    args.artifacts.mkdir(mode=0o700)
    with tempfile.TemporaryDirectory(prefix="ntq-", dir="/tmp") as directory:
        run(args, Path(directory))


if __name__ == "__main__":
    main()
