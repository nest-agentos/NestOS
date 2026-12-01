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
import tempfile
import time

WORKSPACE = Path("/workspace")
MIN_GROUP_TIMEOUT_SECONDS = 30
GROUP_TIMEOUT_SECONDS = 180
# Leave time inside the Cells process limit to verify the source and write the receipt.
BATCH_TEST_BUDGET_SECONDS = 570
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


def matching_checkout(directory, source_commit):
    command = ["git", "-c", f"safe.directory={directory}"]
    try:
        head = subprocess.check_output([*command, "rev-parse", "HEAD"], cwd=directory, text=True, timeout=5).strip()
        if head != source_commit:
            return False
        return not subprocess.check_output(
            [*command, "status", "--porcelain", "--untracked-files=no"], cwd=directory, text=True, timeout=8
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return False


def deployed_checkout(request, selected=None):
    version, commit = request["version"], request["sourceCommit"]
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", version) or not re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", commit):
        return None, result("release.source", "retry", "Invalid release or commit identity.", "VERIFICATION_RELEASE_INVALID")
    try:
        manifest = json.loads((WORKSPACE / "release/httpd" / version / "release.json").read_text())
    except (OSError, ValueError):
        return None, result("release.source", "retry", "Could not inspect the release manifest.", "VERIFICATION_SOURCE_UNAVAILABLE")
    if manifest.get("id") != version or manifest.get("commit") != commit or manifest.get("dirty") is not False:
        return None, result("release.source", "retry", "Release manifest does not match a clean deployed commit.", "VERIFICATION_RELEASE_MISMATCH")

    snapshot = WORKSPACE / "_nestos/verification-source" / commit
    candidates = [selected] if selected is not None else [WORKSPACE, snapshot]
    for directory in candidates:
        if directory.resolve() == directory and matching_checkout(directory, commit):
            return directory, result("release.source", "passed", f"Release manifest and clean checkout agree on {version} at {commit[:12]}.")
    return None, result("release.source", "retry", "No clean checkout matches the running release.", "VERIFICATION_SOURCE_MISMATCH")


class VerificationRunError(Exception):
    def __init__(self, code, detail):
        super().__init__(detail)
        self.code = code


def vitest_options(package, label):
    try:
        metadata = json.loads((package / "package.json").read_text())
        major = int(metadata["version"].split(".")[0])
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise VerificationRunError("VERIFICATION_TEST_RUNNER_UNAVAILABLE", f"{label}: cannot read Vitest version") from error
    options = ["--no-cache", "--maxWorkers=1", "--minWorkers=1"]
    if major >= 3:
        options.append("--configLoader=runner")
    return options


def start_group(args, cwd, env, label, diagnostic, deadline, group_timeout):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise VerificationRunError("VERIFICATION_TEST_BATCH_BUDGET", f"{label}: batch time budget exhausted before starting")
    try:
        return subprocess.run(args, cwd=cwd, env=env, stdout=subprocess.DEVNULL,
                              stderr=diagnostic, timeout=min(group_timeout, remaining), check=False)
    except subprocess.TimeoutExpired as error:
        if remaining < group_timeout:
            raise VerificationRunError("VERIFICATION_TEST_BATCH_BUDGET", f"{label}: batch time budget exhausted while running") from error
        raise VerificationRunError("VERIFICATION_TEST_TIMED_OUT", f"{label}: timed out after {group_timeout}s") from error
    except OSError as error:
        raise VerificationRunError("VERIFICATION_TEST_START_FAILED", f"{label}: process could not start (errno {error.errno})") from error


ACCESS_FAILURE = re.compile(r"EROFS|EACCES|EPERM|permission denied|read.only file system", re.IGNORECASE)


def missing_report(exit_code, label, diagnostic):
    diagnostic.seek(0)
    detail = diagnostic.read(8192).decode("utf-8", errors="replace")
    if re.search(r"Unknown option|unrecognized option", detail, re.IGNORECASE):
        return VerificationRunError("VERIFICATION_TEST_OPTIONS_UNSUPPORTED", f"{label}: Vitest rejected its command options")
    if ACCESS_FAILURE.search(detail):
        return VerificationRunError("VERIFICATION_TEST_ACCESS_DENIED", f"{label}: the runner could not access a required file or directory")
    return VerificationRunError("VERIFICATION_TEST_REPORT_MISSING", f"{label}: exit {exit_code}, JSON report not generated")


def report_counts(output, exit_code, minimum, label, diagnostic):
    if not output.is_file():
        raise missing_report(exit_code, label, diagnostic)
    try:
        report = json.loads(output.read_text())
        passed, failed = report["numPassedTests"], report["numFailedTests"]
        suites = report["testResults"]
        if not all(type(value) is int and value >= 0 for value in (passed, failed)) or not isinstance(suites, list):
            raise ValueError("invalid report counts or suites")
        if any(suite.get("status") == "failed" and not suite.get("assertionResults") for suite in suites):
            raise VerificationRunError("VERIFICATION_TEST_SUITE_FAILED", f"{label}: a suite could not load or initialize")
        if any(ACCESS_FAILURE.search(message[:2000])
               for suite in suites for assertion in suite.get("assertionResults", [])
               if assertion.get("status") == "failed" for message in assertion.get("failureMessages", [])):
            raise VerificationRunError("VERIFICATION_TEST_ACCESS_DENIED", f"{label}: test could not access a required file or directory")
        if (exit_code != 0) != (failed > 0) or passed + failed < minimum:
            raise ValueError("incomplete execution")
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        raise VerificationRunError("VERIFICATION_TEST_REPORT_INVALID", f"{label}: exit {exit_code}, JSON report is incomplete or invalid") from error
    return passed, failed


def resolve_group_timeout(request):
    value = request.get("timeoutSeconds")
    if isinstance(value, int) and not isinstance(value, bool) and MIN_GROUP_TIMEOUT_SECONDS <= value <= BATCH_TEST_BUDGET_SECONDS:
        return value
    return GROUP_TIMEOUT_SECONDS


def run_group(spec, case_id, checkout, deadline, group_timeout):
    workspace, tests, pattern = spec
    label = f"{workspace} ({', '.join(tests)})"
    cwd = checkout / workspace
    files = [f"tests/{name}.test.ts" for name in tests]
    missing = [file for file in files if not (cwd / file).is_file()]
    if missing:
        raise VerificationRunError("VERIFICATION_TEST_SOURCE_MISSING", f"{label}: missing {', '.join(missing)}")
    package = cwd / "node_modules/vitest"
    vitest = package / "vitest.mjs"
    if not vitest.is_file():
        raise VerificationRunError("VERIFICATION_TEST_RUNNER_UNAVAILABLE", f"{label}: Vitest is missing")
    env = {**os.environ, "CI": "true"}
    if case_id == "terminal.ssh-tmux":
        env["NESTOS_TEST_SSH_TMUX"] = "1"
        env["PATH"] = str(Path(__file__).parent / "dependencies/bin") + ":" + env["PATH"]
    with tempfile.TemporaryDirectory(prefix="nestos-verification-") as temporary:
        output = Path(temporary) / "receipt.json"
        args = ["node", str(vitest), "run", *vitest_options(package, label),
                "--reporter=json", f"--outputFile={output}", *files]
        if pattern:
            args += ["-t", pattern]
        with tempfile.TemporaryFile() as diagnostic:
            executed = start_group(args, cwd, env, label, diagnostic, deadline, group_timeout)
            return report_counts(output, executed.returncode, 2 if case_id == "terminal.ssh-tmux" else 1, label, diagnostic)


def automated(case_id, checkout, deadline, group_timeout):
    passed = 0
    failed = 0
    errors = []
    for spec in SOURCE_CASES[case_id]:
        try:
            group_passed, group_failed = run_group(spec, case_id, checkout, deadline, group_timeout)
            passed += group_passed
            failed += group_failed
        except VerificationRunError as error:
            errors.append(error)
    if errors:
        summary = "; ".join(map(str, errors))
        if passed or failed:
            summary = f"{passed} passed, {failed} failed before error: {summary}"
        return result(case_id, "retry", summary[:400], errors[0].code)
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
    group_timeout = resolve_group_timeout(request)
    deadline = time.monotonic() + BATCH_TEST_BUDGET_SECONDS
    checkout, base = deployed_checkout(request)
    if checkout is None:
        return [result(case, "retry", base["evidence"], base["code"]) for case in case_ids]
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as workers:
        receipts = list(workers.map(lambda case: base if case == "release.source" else automated(case, checkout, deadline, group_timeout), case_ids))
    checked, final = deployed_checkout(request, checkout)
    if checked is None:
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
