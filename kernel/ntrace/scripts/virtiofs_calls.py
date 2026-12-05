#!/usr/bin/env python3
"""Render startup and request calls from an existing NTrace virtio-fs capture."""
import argparse
from collections import Counter
import json
from pathlib import Path
import re
import tomllib

# Values from linux/include/uapi/linux/fuse.h.
OPCODES = {
    1: "LOOKUP", 3: "GETATTR", 4: "SETATTR", 12: "RENAME", 14: "OPEN",
    15: "READ", 16: "WRITE", 18: "RELEASE", 20: "FSYNC", 25: "FLUSH",
    35: "CREATE", 45: "RENAME2", 52: "STATX",
}
USER_FUSE = {
    "os.open": ({1, 14, 35}, None),
    "os.read": ({15}, "fuse_file_read_iter"),
    "os.write": ({16}, "fuse_file_write_iter"),
    "os.replace": ({12, 45}, "fuse_rename2"),
    "os.close": ({18, 25}, None),
}


def read_json(path):
    return json.loads(path.read_text())


def read_jsonl(path):
    if path.exists():
        return [json.loads(line) for line in path.read_text().splitlines()]
    return []


def opcode(value):
    return f"FUSE_{OPCODES[value]}" if value in OPCODES else f"opcode={value}"


def stage_us(lifecycle, stage):
    for line in lifecycle["vmm"]:
        if f"stage={stage} " in line:
            match = re.search(r"\belapsed_us=(\d+)", line)
            if match:
                return f"{match[1]} μs"
    return "无耗时记录"


def startup(artifacts):
    vm = read_json(artifacts / "vm.json")
    machine = read_json(artifacts / "machine.json")
    lifecycle = read_json(artifacts / "lifecycle.json")
    with (artifacts / "fc-server.toml").open("rb") as stream:
        binding = tomllib.load(stream)["bindings"]["project"]
    fs = machine["fs"][0]
    boot = machine["boot-source"]
    cpu = machine["machine-config"]
    response = vm["response"]
    elapsed = (vm["host_create_end_ns"] - vm["host_create_start_ns"]) / 1_000_000
    backend = lifecycle["fc_server"][0]["fields"]
    mode = "ro" if binding["read_only"] else "rw"
    return f"""## 从创建 VM 到 Guest 挂载

```text
用户态:POST /v1/vms(id={vm['vm_id']}, profile={response['profile']}, directories={response['directories']})
  → fc-server:resource_operations::create_vm(spec)
  → fc-server:virtiofs::start(source={binding['source']}, mode={mode}, cache={binding.get('cache', 'never')})
      → virtiofsd:启动(shared_dir=/source, socket=/socket/fs.sock)
      ↳ backend_listening, {backend['elapsed_ms']} ms [fc-server 日志]
  → jailer:Env::run(machine.json)
      → Firecracker:启动(kernel={boot['kernel_image_path']}, vcpus={cpu['vcpu_count']}, memory={cpu['mem_size_mib']} MiB)
  → Firecracker:Fs::new(fs_id={fs['fs_id']}, tag={fs['tag']}, socket={fs['socket']})
      ↳ vhost-user connect OK, {stage_us(lifecycle, 'connect')} [VMM 日志]
  → Firecracker:Fs::activate(Guest RAM, interrupt)
      → Firecracker:VhostUserHandle::setup_backend(memory table, virtqueue, kick/call eventfd) [源码关系]
      ↳ activate OK, {stage_us(lifecycle, 'activate')} [VMM 日志]
  → Guest:mount-bindings → mount(tag={fs['tag']}, target={binding['target']}, options={mode},nodev,nosuid)
      ↳ virtiofs 挂载已确认 [findmnt]
```

创建接口用时 {elapsed:.1f} ms，返回 `state={response['state']}` 和 `guestReady={response['guestReady']}`。Guest 挂载另由 `findmnt` 核对。

Firecracker 的内核启动参数见 [machine.json](machine.json)。Guest 实际收到的参数（含 MMIO 地址和 IRQ）见 [guest-cmdline.txt](guest-cmdline.txt)。
"""


def qemu_startup(artifacts):
    launch = read_json(artifacts / "qemu-launch.json")
    qmp = read_json(artifacts / "qmp-status.json")
    trace = (artifacts / "qemu-trace.log").read_text(errors="replace")
    boot = launch["argv"][launch["argv"].index("-kernel") + 1]
    mode = "ro" if launch["read_only"] else "rw"
    messages = re.findall(r"vhost_user_write .*?\(([^)]+)\)", trace)
    protocol = ", ".join(dict.fromkeys(messages)) or "启动日志中无可解码消息"
    queues = len(re.findall(r"vhost_virtqueue_start_out [^\n]*:virtio-user-fs\b", trace))
    receipt = "已观测启动返回" if re.search(r"vhost_dev_start_out [^\n]*:virtio-user-fs\b", trace) else "启动返回探针无记录"
    return f"""## 从 QEMU 命令到 Guest 挂载

```text
宿主用户态:启动 QEMU(kernel={boot}, vcpus={launch['vcpus']}, memory={launch['memory_mib']} MiB)
  → Host virtiofsd:启动(cache={launch['cache']}, mode={mode}) 并监听 vhost-user socket
  → QEMU vhost-user-fs:vuf_device_realize(chardev=fs, tag=project) [源码关系]
      ↳ 协商并创建 hiprio/request virtqueue
  → QEMU vhost-user-fs:vuf_set_status(virtio status) → vuf_start(vdev) [源码关系]
  → QEMU vhost:vhost_dev_start(vrings=true)
      ↳ {receipt}；virtqueue 启动返回 {queues} 条 [QEMU trace]
  → Guest:mount(tag=project, target={launch['mount_target']}, mode={mode})
      ↳ virtiofs 挂载已确认 [findmnt]
```

QMP 返回 `status={qmp['status']}`。采集到的 vhost-user 发送消息类型为 {protocol}。
完整参数见 [QEMU 命令](qemu-launch.json)、[Guest 内核命令行](guest-cmdline.txt) 和 [QEMU 原始阶段日志](qemu-trace.log)。
"""


def requests(session, events):
    result = []
    for pair in read_json(session / "fuse-requests.json"):
        submit, complete = (events[pair[key]] for key in ("from", "to"))
        request = submit["fuse"]
        if ((request["connection"], request["unique"], request["opcode"])
            != tuple(complete["fuse"][key] for key in ("connection", "unique", "opcode"))):
            raise ValueError(f"FUSE event identity mismatch at {pair['from']}")
        result.append((pair, submit, complete))
    return result


def tied_requests(call, pairs):
    codes, _ = USER_FUSE.get(call["function"], (set(), None))
    return [
        (pair, submit, complete)
        for pair, submit, complete in pairs
        if submit["tid"] == call["pid"]
        and submit["fuse"]["opcode"] in codes
        and call["start_ns"] <= submit["timestamp_ns"] <= complete["timestamp_ns"] <= call["end_ns"]
    ]


def examples(calls, pairs, selected):
    if selected:
        matches = [entry for entry in pairs if selected == request_key(entry[1])]
        if not matches:
            raise ValueError(f"no completed FUSE request {selected}")
        entry = matches[0]
        return [(next((call for call in calls if tied_requests(call, [entry])), None), entry)]
    examples = []
    for name in ("os.open", "os.write", "os.replace", "os.read"):
        candidates = [call for call in calls if call["function"] == name]
        match = next(((call, linked[0]) for call in candidates if (linked := tied_requests(call, pairs))), None)
        if match:
            examples.append(match)
        else:
            codes, _ = USER_FUSE[name]
            entry = next((entry for entry in pairs if entry[1]["fuse"]["opcode"] in codes), None)
            if entry:
                examples.append((None, entry))
    return examples or [(None, pair) for pair in pairs[:1]]


def request_key(event):
    return f"{event['fuse']['connection']}:{event['fuse']['unique']}"


def backend_line(submit, complete, events, uncertainty):
    names = {15: "virtiofsd_read", 16: "virtiofsd_write"}
    name = names.get(submit["fuse"]["opcode"])
    start, end = submit["host_timestamp_ns"], complete["host_timestamp_ns"]
    if not name or start is None or end is None or uncertainty is None:
        return "virtiofsd:处理请求 [源码关系，当前证据无同请求 ID]"
    candidates = [
        (identifier, event["tid"])
        for identifier, event in events.items() if event["name"] == name
        and start - uncertainty <= event["timestamp_ns"] <= end + uncertainty
    ]
    if not candidates:
        return "virtiofsd:处理请求 [源码关系，对齐窗口内无同型后端探针]"
    operation = name.removeprefix("virtiofsd_")
    identifiers = ", ".join(f"{identifier}/tid={tid}" for identifier, tid in candidates[:3])
    suffix = f"，另有 {len(candidates) - 3} 条" if len(candidates) > 3 else ""
    return (f"virtiofsd:Server::{operation}(事件 {identifiers}{suffix}) "
            "[时间窗口内候选；探针仅采集入口，未采集参数、结果或 FUSE ID]")


def user_result(call):
    if call["errno"] is not None:
        return f"errno={call['errno']}"
    result = call["result"]
    if call["function"] in ("os.read", "os.write"):
        return f"{result} bytes"
    if call["function"] == "os.open":
        return f"fd={result}"
    return "成功" if result is None else f"result={result}"


def call_lines(call, entry, events, uncertainty):
    pair, submit, complete = entry
    key = request_key(submit)
    op = opcode(submit["fuse"]["opcode"])
    end = []
    if call:
        args = ", ".join(f"{k}={v!r}" for k, v in call["arguments"].items())
        elapsed = (call["end_ns"] - call["start_ns"]) / 1000
        result = user_result(call)
        start = [f"Guest 用户态:{call['function']}({args}) [实测入口]"]
        end = [f"  ← Guest 用户态:{call['function']} 返回 {result}，调用耗时 {elapsed:.1f} μs [实测返回]"]
        _, function = USER_FUSE[call["function"]]
        if call["function"] == "os.open":
            function = {1: "fuse_lookup", 14: "fuse_open", 35: "fuse_atomic_open / fuse_create"}.get(submit["fuse"]["opcode"])
        if function:
            start.append(f"  → Guest FUSE:{function}(…) [源码关系]")
    else:
        start = ["Guest 用户态:单次调用未在此请求中定位"]
    return [
        *start,
        f"  → Guest virtio_fs:virtio_fs_enqueue_req(connection:unique={key}, {op})",
        f"      ↳ virtqueue_add_sgs(vq, sgs, out_sgs, in_sgs, req, GFP_ATOMIC) 成功发布 [事件 {pair['from']}；形参来自源码]",
        f"  → {backend_line(submit, complete, events, uncertainty)}",
        f"  → Guest virtio_fs:virtio_fs_request_complete(connection:unique={key}, result={complete['fuse']['result']})",
        f"      ↳ Guest 提交到完成 {pair['latency_ns'] / 1000:.1f} μs [事件 {pair['to']}；同 FUSE ID 配对]",
        *end,
    ]


def data_path(artifacts, selected):
    session = artifacts / "trace"
    events = dict(read_jsonl(session / "events.jsonl"))
    pairs = requests(session, events)
    calls = read_jsonl(artifacts / "guest-user-calls.jsonl")
    mapping = read_json(session / "clocks.json").get("mapping", {})
    counts = Counter(opcode(submit["fuse"]["opcode"]) for _, submit, _ in pairs)
    summary = read_json(session / "summary.json")
    yield "## 从 Guest 用户态操作到请求完成"
    yield (f"采集配对了 {len(pairs)} 个 Guest FUSE 请求。"
           f"同窗口记录 {summary['kvm_events']} 条 KVM MMIO 和 {summary['backend_events']} 条 virtiofsd 入口。")
    yield "、".join(f"{name} × {count}" for name, count in counts.most_common()) + "。"
    if summary["reasons"]:
        yield "采集存在缺口 · " + "；".join(summary["reasons"])
    for call, entry in examples(calls, pairs, selected):
        lines = call_lines(call, entry, events, mapping.get("uncertainty_ns"))
        yield "```text\n" + "\n".join(lines) + "\n```"
    yield ("用户态与 Guest FUSE 之间按同一线程、操作类型和调用时间窗口定位。"
           "FUSE 提交与完成使用连接和 unique 精确配对。"
           "MMIO 和 virtiofsd 只提供时间线旁证；具体 KVM 通知和后端调用的请求归属未测得。")


def render(artifacts, selected=None):
    startup_report = qemu_startup if (artifacts / "qemu-launch.json").exists() else startup
    return "\n\n".join(("# virtio-fs 调用过程", startup_report(artifacts), *data_path(artifacts, selected))) + "\n"


def main():
    parser = argparse.ArgumentParser(description="Render a readable NTrace virtio-fs call report")
    parser.add_argument("artifacts", type=Path)
    parser.add_argument("--request", metavar="CONNECTION:UNIQUE")
    args = parser.parse_args()
    try:
        print(render(args.artifacts, args.request), end="")
    except (OSError, ValueError, KeyError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
