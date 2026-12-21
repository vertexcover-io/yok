#!/usr/bin/env python3
"""Run one Xcode test target, or one file of it, and fail when it should.

    xcode_test.py --target APPTests [--file PATH] [--deadline SECONDS] -- XCODEBUILD_FLAGS...

xcodebuild alone exits 0 when a name matches no test, and can wait for a simulator without end.
This fails a run of zero tests, stops the run at the deadline, and prints one line of counts.
The flags after -- are the project's own: workspace, scheme, destination, derived data, signing.
"""
# macOS ships Python 3.9, which needs this for the type hints below.
from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path

DEFAULT_DEADLINE_SECONDS = 1800
# xcodebuild's own limit for one test, so one stuck test fails before the whole run's deadline.
ONE_TEST_SECONDS = 300


def only_testing(target: str, file: str | None) -> str:
    """A file holds one test type with the file's name, which is what xcodebuild selects by."""
    return target if file is None else f"{target}/{Path(file).stem}"


def describe(summary: dict, label: str) -> tuple[str, bool]:
    """The line to print, and whether the run counts as passed."""
    total, passed, failed = summary["totalTestCount"], summary["passedTests"], summary["failedTests"]
    lines = [f"{label}: {total} tests, {passed} passed, {failed} failed"]
    lines += [f"  FAILED {f['testIdentifierString']}: {f['failureText']}" for f in summary.get("testFailures", [])]
    if total == 0:
        lines.append(f"no tests matched {label}")
    elif passed == 0 and failed == 0:
        lines.append(f"every test of {label} was skipped")
    return "\n".join(lines), passed > 0 and failed == 0


def run_xcodebuild(command: list[str], deadline: int) -> int | None:
    """The exit code, or None when the deadline stopped xcodebuild and the processes it started.

    An app the run launched inside the simulator belongs to the simulator, and may still be open.
    """
    process = subprocess.Popen(command, start_new_session=True)
    try:
        return process.wait(timeout=deadline)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        process.wait()
        return None


def no_results(label: str, code: int, tool_error: str) -> str:
    """What to print when the results cannot be read: a failed build, or an Xcode older than 16."""
    last = (tool_error.strip().splitlines() or ["no message"])[-1]
    return (
        f"{label}: no test results (xcodebuild exit {code}). The build failed, "
        f"or this Xcode is older than 16 and cannot report them: {last}"
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--target", required=True)
    parser.add_argument("--file")
    parser.add_argument("--deadline", type=int, default=DEFAULT_DEADLINE_SECONDS)
    parser.add_argument("flags", nargs="+")
    args = parser.parse_args()

    label = only_testing(args.target, args.file)
    scratch = Path(tempfile.mkdtemp(prefix="xcode-test-"))
    result = scratch / "result.xcresult"
    command = [
        "xcodebuild", "test", *args.flags, "-quiet",
        f"-only-testing:{label}", "-resultBundlePath", str(result),
        "-test-timeouts-enabled", "YES", "-maximum-test-execution-time-allowance", str(ONE_TEST_SECONDS),
        "-collect-test-diagnostics", "never",
    ]  # fmt: skip
    try:
        code = run_xcodebuild(command, args.deadline)
        if code is None:
            print(f"{label}: stopped after {args.deadline}s without finishing", file=sys.stderr)
            return 124
        summary = subprocess.run(
            ["xcrun", "xcresulttool", "get", "test-results", "summary", "--path", str(result)],
            capture_output=True, text=True,
        )  # fmt: skip
        if summary.returncode != 0:
            print(no_results(label, code, summary.stderr), file=sys.stderr)
            return code or 1
        text, passed = describe(json.loads(summary.stdout), label)
        print(text)
        return 0 if passed and code == 0 else (code or 1)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
