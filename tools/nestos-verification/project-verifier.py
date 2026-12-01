#!/usr/bin/python3
"""Registered verification cases for the NestOS HTTP project."""
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

WORKSPACE = Path("/workspace")
SOURCE_CASES = {
    "cells.path-links": [("ui/app-shell", ["system-path-link", "system-path-navigation-refresh"], None)],
    "workbench.file-creation": [("ui/app-shell", ["project-file-creation"], None)],
    "kanban.decision-controls": [
        ("libraries/kanban-ui", ["decision-progress", "decision-recurrence", "decision-options"], None),
        ("libraries/kanban", ["recurrence-admission", "board-settings"], None),
    ],
    "workbench.window-identity": [("ui/app-shell", ["workbench-windows", "workbench-tabs", "project-workbench-ui"], None)],
    "workbench.entertainment": [("ui/app-shell", ["entertainment-navigation"], None)],
    "dream.gitlog": [
        ("backend/app-core", ["dream-git-history", "dream-host-runtime"], None),
        ("ui/app-shell", ["project-navigation-reads"], None),
        ("libraries/kanban-ui", ["decision-table-data", "decision-progress"], None),
    ],
    "terminal.ssh-tmux": [("apps/http-app", ["multi-user"], "isolates SSH connections|resumes real tmux over SSH")],
    "chat.dictation": [
        ("ui/app-shell", ["chat-dictation"], None),
        ("libraries/llm-ui", ["dictation"], None),
    ],
}
BINDINGS = {
    "b7b579247c7c261ccb48e053d2fb2e83a3226f8ee6a085e3f52b705a47298534": ["cells.path-links"],
    "85708ea9221af7748cd50d2ea4dd85101570043ce8af2aca9c508f7901f3bc9f": ["workbench.file-creation"],
    "527d963f3b8f6b99af90d434bee032646d042ee5721ad6c21e70c762fc824e46": ["kanban.decision-controls"],
    "c3f859074806a6741b56b9fd5ffc92358c6cb49164f1a1468825849ae5cd78f1": ["workbench.window-identity"],
    "68f781f17756d4116d614f5b4519318de06f74ad053d26fa8e2be1847b1224aa": ["workbench.entertainment"],
    "719e06e8a51df49a84f819f9f0713b4b3ebd5eabb1c3d5a2e6510bf642108d98": ["dream.gitlog"],
    "6faa6fca4eb2fe199d696b386783c9030235f7558a8cbfbda6d04eff71f87898": ["terminal.ssh-tmux"],
    "8025d05b320fa9fa28d1f304be4cba0fc120d93ffcaa121a75bddcc3c364caa1": ["chat.dictation"],
}


def result(case_id, outcome, evidence, code=None):
    receipt = {"id": case_id, "outcome": outcome, "evidence": evidence}
    if code:
        receipt["code"] = code
    return receipt


def deployed_checkout(request):
    version = request["version"]
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", version):
        return result("release.source", "retry", "Invalid release version.", "VERIFICATION_RELEASE_INVALID")
    try:
        manifest = json.loads((WORKSPACE / "release/httpd" / version / "release.json").read_text())
        command = ["git", "-c", "safe.directory=/workspace"]
        head = subprocess.check_output([*command, "rev-parse", "HEAD"], cwd=WORKSPACE, text=True, timeout=5).strip()
        dirty = subprocess.check_output(
            [*command, "status", "--porcelain", "--untracked-files=no"], cwd=WORKSPACE, text=True, timeout=8
        ).strip()
    except (OSError, ValueError, subprocess.SubprocessError):
        return result("release.source", "retry", "Could not inspect the release manifest and checkout.", "VERIFICATION_SOURCE_UNAVAILABLE")
    if manifest.get("id") != version or manifest.get("commit") != request["sourceCommit"] or manifest.get("dirty") is not False:
        return result("release.source", "retry", "Release manifest does not match the requested source.", "VERIFICATION_RELEASE_MISMATCH")
    if head != request["sourceCommit"] or dirty:
        return result("release.source", "retry", "Clean checkout for the running release is required.", "VERIFICATION_SOURCE_MISMATCH")
    return result("release.source", "passed", f"Release manifest and clean checkout agree on {version} at {head[:12]}.")


def run_group(spec, case_id, index):
    workspace, tests, pattern = spec
    cwd = WORKSPACE / workspace
    output = Path("/tmp") / f"{case_id}-{index}.json"
    files = [f"tests/{name}.test.ts" for name in tests]
    if any(not (cwd / file).is_file() for file in files):
        raise FileNotFoundError("One or more registered test files are unavailable")
    vitest = cwd / "node_modules/vitest/vitest.mjs"
    args = ["node", str(vitest), "run", "--no-cache", "--configLoader=runner", "--maxWorkers=1", "--reporter=json", f"--outputFile={output}", *files]
    if pattern:
        args += ["-t", pattern]
    env = {**os.environ, "CI": "true"}
    if case_id == "terminal.ssh-tmux":
        env["NESTOS_TEST_SSH_TMUX"] = "1"
        env["PATH"] = str(Path(__file__).parent / "dependencies/bin") + ":" + env["PATH"]
    executed = subprocess.run(args, cwd=cwd, env=env, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=75, check=False)
    report = json.loads(output.read_text())
    counts = (report["numPassedTests"], report["numFailedTests"])
    if (executed.returncode and counts[1] == 0) or sum(counts) < (2 if case_id == "terminal.ssh-tmux" else 1):
        raise ValueError("Vitest did not report completed checks")
    return counts


def automated(case_id):
    try:
        counts = [run_group(spec, case_id, index) for index, spec in enumerate(SOURCE_CASES[case_id])]
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        return result(case_id, "manual", "The registered test did not produce a complete execution report.", "VERIFICATION_TEST_ENVIRONMENT")
    passed = sum(row[0] for row in counts)
    failed = sum(row[1] for row in counts)
    evidence = f"Registered regression fixtures for {case_id}: {passed} passed, {failed} failed against the deployed source."
    if failed:
        return result(case_id, "failed", evidence, "VERIFICATION_FUNCTIONAL_CHECK_FAILED")
    return result(case_id, "passed", evidence)


def suite_revision(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def execute(request, revision):
    if request["action"] == "suite":
        return {
            "revision": revision, "bindings": BINDINGS,
            "cases": [{"id": "release.source", "kind": "baseline"}] +
                     [{"id": name, "kind": "check"} for name in SOURCE_CASES],
        }
    case_ids = request["caseIds"]
    if request["suiteRevision"] != revision or any(case not in SOURCE_CASES and case != "release.source" for case in case_ids):
        return [result(case, "retry", "Registered verification suite changed.", "VERIFICATION_SUITE_CHANGED") for case in case_ids]
    base = deployed_checkout(request)
    if base["outcome"] != "passed":
        return [result(case, "retry", base["evidence"], base["code"]) for case in case_ids]
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as workers:
        receipts = list(workers.map(lambda case: base if case == "release.source" else automated(case), case_ids))
    final = deployed_checkout(request)
    if final["outcome"] != "passed":
        return [result(case, "retry", final["evidence"], final["code"]) for case in case_ids]
    return receipts


def main():
    request = json.loads(sys.argv[1])
    response = {key: request[key] for key in ("operationId", "serviceId", "version", "sourceCommit")}
    if "suiteRevision" in request:
        response["suiteRevision"] = request["suiteRevision"]
    response["result"] = execute(request, suite_revision(Path(__file__)))
    print(json.dumps(response, ensure_ascii=False))


if __name__ == "__main__":
    main()
