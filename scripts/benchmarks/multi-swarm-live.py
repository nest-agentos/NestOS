"""Manually run two proposal and two revision trials through authenticated AppBus."""
import argparse
import concurrent.futures
import json
import os
import ssl
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

new_id = lambda: str(uuid.uuid4())
parser = argparse.ArgumentParser()
parser.add_argument("--origin", required=True)
parser.add_argument("--connection", required=True)
parser.add_argument("--model", required=True)
parser.add_argument("--journal", required=True, type=Path)
parser.add_argument("--start", action="store_true", help="Confirm paid execution of all four previews")
args = parser.parse_args()
cert = Path(json.loads(Path("nestos.json").read_text())["http"]["certDir"]).expanduser()
tls = ssl.create_default_context(cafile=str(cert / "ca.crt"))
tls.load_cert_chain(cert / "client.crt", cert / "client.key")
identity = [args.origin, args.connection, args.model]


def bus(method, data, write=False):
    route = "command" if write else "query"
    headers = {"Content-Type": "application/json"}
    if write:
        headers["Idempotency-Key"] = data["operationId"]
    url = args.origin.rstrip("/") + "/api/v1/bus/" + route + "/roomWorkflows." + method
    request = urllib.request.Request(url, json.dumps(data).encode(), headers)
    try:
        with urllib.request.urlopen(request, context=tls, timeout=30) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        envelope = json.load(error)
        raise RuntimeError((error.code, envelope.get("error", envelope).get("code"))) from None
    if write and result.get("status") != "succeeded":
        raise RuntimeError((result.get("status"), result.get("error", {}).get("code")))
    return result


def prepare(scenario):
    scope = dict(projectId="root", runId=new_id(), branchId=new_id())
    data = dict(evidenceEntryIds=[], benchmark=dict(scenario=scenario, connectionId=args.connection, modelId=args.model))
    preview = bus("preview", dict(**scope, **data, operationId=new_id()))
    nodes = preview["resolvedPlan"]["nodes"]
    print(scenario, scope["runId"], [(n["nodeId"], [m["modelId"] for m in n["executor"].get("settings", {}).get("members", [])]) for n in nodes], flush=True)
    choices = nodes[0]["executor"].get("proposalOptions", [])
    approved = [bus("preview", dict(**scope, operationId=new_id(), plan=o["plan"], evidenceEntryIds=[]))["confirmDigest"] for o in choices]
    return dict(command=dict(**scope, **data, kind="start", operationId=new_id(), confirmDigest=preview["confirmDigest"]), allowed=approved)


def outcome(scope, scenario, view, rows):
    current = [r for r in rows if not any(n["nodeId"] == r["nodeId"] and n.get("scopeTag") == r.get("scopeTag") and n["attemptSeq"] > r["attemptSeq"] for n in rows)]
    failed = next((r for r in current if r["status"] in ("blocked", "canceled", "paused_auth")), None)
    if failed:
        return failed.get("errorCode") or failed["status"]
    if scenario == "revision":
        architects = [r for r in rows if r["nodeId"] == "Swarm_Architect"]
        if len(architects) != 2 or len({r["roomId"] for r in architects}) != 2:
            return "REVISION_NOT_OBSERVED"
        if any(r.get("errorCode") == "MAX_ITERATIONS_REACHED" and r["nodeId"] == "Swarm_Critic"
               and r["attemptSeq"] == 2 and r["status"] == "waiting_approval" for r in rows):
            if not any(r["nodeId"] == "Gate_CitationCheck" for r in rows):
                return "revision-limit-confirmed"
    final_ids = {n["nodeId"] for n in view["plan"]["nodes"]
                 if n["executor"].get("settings", {}).get("title") == "Swarm_Synthesizer"}
    final = next((r for r in current if r["nodeId"] in final_ids), None)
    if not final or not final.get("publishedSnapshotId") or any(r["status"] != "completed" for r in current):
        return "UNEXPECTED_TERMINAL_STATE"
    snapshot = bus("readSnapshot", dict(**scope, operationId=new_id(), snapshotId=final["publishedSnapshotId"]))
    return "completed" if any(e["kind"] == "decision" and e["status"] == "active" for e in snapshot["entries"]) else "MISSING_FINAL_DECISION"


def run(trial):
    command = trial["command"]
    bus("change", command, True)
    scope = {k: command[k] for k in ("projectId", "runId", "branchId")}
    before = None
    for _ in range(380):
        view = bus("readBranch", dict(**scope, operationId=new_id()))
        rows = [r for r in view["invocations"] if r["nodeId"] != "$input"]
        detail = [(r["nodeId"], r["attemptSeq"], r["status"], r.get("errorCode")) for r in rows]
        if detail != before:
            print(json.dumps(dict(run=scope["runId"], stages=detail, budget=view["budget"]), ensure_ascii=False), flush=True)
            before = detail
        held = next((r for r in rows if r.get("proposedPlan") and r["status"] == "waiting_approval"), None)
        if held:
            preview = bus("preview", dict(**scope, operationId=new_id(), plan=held["proposedPlan"], evidenceEntryIds=[]))
            if preview["confirmDigest"] not in trial["allowed"]:
                raise ValueError("PROPOSAL_CONFIRMATION_DRIFT")
            op = str(uuid.uuid5(uuid.UUID(command["operationId"]), held["invocationId"]))
            bus("change", dict(**scope, kind="approveSubplan", invocationId=held["invocationId"], snapshotId=held["reviewSnapshotId"],
                               expectedConfirmDigest=view["confirmDigest"], confirmDigest=preview["confirmDigest"], operationId=op), True)
            continue
        if rows and all(r["status"] not in ("running", "queued", "pending", "canceling") for r in rows):
            for row in rows:
                tools = bus("listAudit", dict(**scope, operationId=new_id(), invocationId=row["invocationId"], kind="tool", limit=100))
                counts = {}
                for span in tools:
                    payload = bus("readAudit", dict(**scope, operationId=new_id(), spanId=span["spanId"]))["payload"]["toolExchange"]
                    failed = isinstance(payload["output"], dict) and "error" in payload["output"]
                    key = payload["name"] + (" (error)" if failed else "")
                    counts[key] = counts.get(key, 0) + 1
                print(json.dumps(dict(run=scope["runId"], node=row["nodeId"], invocation=row["invocationId"], snapshot=row.get("publishedSnapshotId"),
                                      toolCounts=counts, span=tools[0]["spanId"] if tools else None)), flush=True)
            return outcome(scope, command["benchmark"]["scenario"], view, rows)
        time.sleep(5)
    return "monitor_timeout"


if args.journal.exists():
    saved = json.loads(args.journal.read_text())
    if saved["target"] != identity:
        raise ValueError("JOURNAL_TARGET_CHANGED")
else:
    saved = dict(target=identity, commands=[prepare(s) for s in ("proposal", "revision") * 2])
    with os.fdopen(os.open(args.journal, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as output:
        json.dump(saved, output)
if args.start:
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        states = list(pool.map(run, saved["commands"]))
    print(json.dumps(dict(states=states)), flush=True)
    raise SystemExit(0 if all(s in ("completed", "revision-limit-confirmed") for s in states) else 2)
