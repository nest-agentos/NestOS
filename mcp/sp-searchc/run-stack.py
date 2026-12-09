"""Run the Rust MCP entrance and its local Reddit and search backends."""

import gzip
import json
import os
from pathlib import Path
import signal
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid

REDDIT_PORT = 8081
SEARCH_PORT = 8888


def report(operation_id, start, phase, result, code=None):
    print(json.dumps({"operation": "sp-searchc.stack", "operationId": operation_id,
                      "phase": phase, "result": result, "code": code,
                      "elapsedMs": round((time.monotonic() - start) * 1000)}), flush=True)


def start(script, environment):
    return subprocess.Popen(script, env={**os.environ, **environment}, start_new_session=True)


def unpack_frontend(directory):
    target = directory / "sp-searchc"
    with gzip.open(directory / "sp-searchc.gz", "rb") as source, \
            tempfile.NamedTemporaryFile(dir=directory, delete=False) as output:
        staged = Path(output.name)
        try:
            shutil.copyfileobj(source, output)
            output.flush()
            staged.chmod(0o700)
            staged.replace(target)
        finally:
            staged.unlink(missing_ok=True)
    return target


def is_listening(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.2):
            return True
    except OSError:
        return False


def await_backends(process):
    deadline = time.monotonic() + 12
    while process.poll() is None and time.monotonic() < deadline:
        if all(is_listening(port) for port in (REDDIT_PORT, SEARCH_PORT)):
            return
        time.sleep(0.1)
    raise RuntimeError("SP_SEARCHC_BACKENDS_NOT_READY")


def signal_group(process, sig):
    try:
        os.killpg(process.pid, sig)
    except ProcessLookupError:
        pass


def stop(processes):
    for process in reversed(processes):
        signal_group(process, signal.SIGTERM)
    for process in reversed(processes):
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            signal_group(process, signal.SIGKILL)
            process.wait()


def terminate(_signum, _frame):
    raise SystemExit(0)


def run(directory):
    operation_id, start_time = str(uuid.uuid4()), time.monotonic()
    processes = []
    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)
    try:
        frontend = unpack_frontend(directory)
        sidecar = start([sys.executable, directory / "launch.py"], {
            "SP_SEARCH_HTTP_PORT": str(REDDIT_PORT), "SP_SEARCH_HTTP_LOOPBACK": "1",
        })
        processes.append(sidecar)
        await_backends(sidecar)
        report(operation_id, start_time, "backends", "ready")
        processes.append(start([frontend], {}))
        while all(process.poll() is None for process in processes):
            time.sleep(0.25)
        raise RuntimeError("SP_SEARCHC_CHILD_EXITED")
    except RuntimeError as error:
        report(operation_id, start_time, "supervise", "failed", str(error))
        return 1
    except OSError:
        report(operation_id, start_time, "supervise", "failed", "SP_SEARCHC_PROCESS_IO_FAILED")
        return 1
    finally:
        stop(processes)
    return 0


if __name__ == "__main__":
    sys.exit(run(Path(__file__).resolve().parent))
