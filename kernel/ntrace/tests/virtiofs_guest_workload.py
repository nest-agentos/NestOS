"""Record userspace call arguments and results for the disposable virtio-fs fixture."""
import os
from pathlib import Path
import sys
import time
import json


def traced(function, fields, *args):
    start = time.monotonic_ns()
    try:
        value = function(*args)
    except OSError as error:
        emit(function, fields, start, None, error.errno)
        raise
    result = len(value) if isinstance(value, bytes) else value
    emit(function, fields, start, result, None)
    return value


def emit(function, arguments, start, result, error):
    print(json.dumps({
        "module": "guest-userspace",
        "function": f"os.{function.__name__}",
        "pid": os.getpid(),
        "arguments": arguments,
        "result": result,
        "errno": error,
        "start_ns": start,
        "end_ns": time.monotonic_ns(),
    }), flush=True)


def read_file(path):
    fd = traced(os.open, {"path": path, "flags": "O_RDONLY"}, path, os.O_RDONLY)
    try:
        return traced(os.read, {"fd": fd, "count": 4096}, fd, 4096)
    finally:
        traced(os.close, {"fd": fd}, fd)


def write_file(path, iteration):
    flags = os.O_CREAT | os.O_WRONLY | os.O_TRUNC
    fd = traced(os.open, {"path": path, "flags": "O_CREAT|O_WRONLY|O_TRUNC", "mode": "0644"},
                path, flags, 0o644)
    try:
        body = f"trace-{iteration}".encode()
        assert traced(os.write, {"fd": fd, "count": len(body)}, fd, body) == len(body)
    finally:
        traced(os.close, {"fd": fd}, fd)


def main():
    mount, mode, iterations = sys.argv[1:]
    os.chdir(mount)
    assert read_file("seed") == b"ntrace-fixture"
    for iteration in range(1, int(iterations) + 1):
        if mode == "rw":
            write_file("pending", iteration)
            traced(os.replace, {"src": "pending", "dst": "result"}, "pending", "result")
        read_file("seed" if mode == "ro" else "result")
        time.sleep(0.05)
    assert mode == "ro" or Path("result").is_file()
    print("NTRACE_IO_OK", flush=True)


if __name__ == "__main__":
    main()
