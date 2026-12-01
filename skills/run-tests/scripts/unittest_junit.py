"""Run Python unittest tests and write a JUnit report, for yok's test audit.

Usage: python3 unittest_junit.py --out FILE [--seed N] [unittest ARGS... | path/test_x.py]
ARGS are what `python -m unittest` takes (discover -s DIR -p PATTERN, or test names). A .py
file runs its TestCase classes and its module-level test_* functions. Exits 1 when a test fails.
"""

from __future__ import annotations

import argparse
import importlib.util
import inspect
import os
import random
import sys
import time
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from types import ModuleType


def flatten(suite: unittest.TestSuite | unittest.TestCase) -> list[unittest.TestCase]:
    if isinstance(suite, unittest.TestCase):
        return [suite]
    return [case for child in suite for case in flatten(child)]


def source_of(test: unittest.TestCase) -> str:
    target = test._testFunc if isinstance(test, unittest.FunctionTestCase) else type(test)
    try:
        path = inspect.getsourcefile(target) or ""
    except TypeError:
        path = ""
    return os.path.relpath(path) if path else ""


def names_of(test: unittest.TestCase) -> tuple[str, str]:
    if isinstance(test, unittest.FunctionTestCase):
        return "", test._testFunc.__name__
    return type(test).__qualname__, test._testMethodName


class JunitResult(unittest.TestResult):
    def __init__(self) -> None:
        super().__init__()
        self.cases: list[ET.Element] = []
        self.started = 0.0
        self.current: ET.Element | None = None

    def startTest(self, test: unittest.TestCase) -> None:
        super().startTest(test)
        classname, name = names_of(test)
        self.current = ET.Element("testcase", file=source_of(test), classname=classname, name=name)
        self.started = time.perf_counter()

    def stopTest(self, test: unittest.TestCase) -> None:
        super().stopTest(test)
        if self.current is not None:
            self.current.set("time", f"{time.perf_counter() - self.started:.6f}")
            self.cases.append(self.current)
        self.current = None

    def mark(self, tag: str, message: str) -> None:
        if self.current is not None and self.current.find(tag) is None:
            ET.SubElement(self.current, tag, message=message.splitlines()[0] if message else "").text = message

    def addFailure(self, test, err) -> None:  # type: ignore[no-untyped-def]
        super().addFailure(test, err)
        self.mark("failure", self._exc_info_to_string(err, test))

    def addError(self, test, err) -> None:  # type: ignore[no-untyped-def]
        super().addError(test, err)
        self.mark("error", self._exc_info_to_string(err, test))

    def addSubTest(self, test, subtest, err) -> None:  # type: ignore[no-untyped-def]
        super().addSubTest(test, subtest, err)
        if err is not None:
            self.mark("failure", self._exc_info_to_string(err, test))

    def addSkip(self, test: unittest.TestCase, reason: str) -> None:
        super().addSkip(test, reason)
        self.mark("skipped", reason)

    def addUnexpectedSuccess(self, test: unittest.TestCase) -> None:
        super().addUnexpectedSuccess(test)
        self.mark("failure", "unexpected success")


def load_file(path: Path) -> unittest.TestSuite:
    sys.path.insert(0, str(path.parent.resolve()))
    spec = importlib.util.spec_from_file_location(path.stem, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {path}")
    module: ModuleType = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    suite = unittest.defaultTestLoader.loadTestsFromModule(module)
    functions = [
        unittest.FunctionTestCase(value)
        for name, value in sorted(vars(module).items())
        if name.startswith("test_") and inspect.isfunction(value)
    ]
    suite.addTests(functions)
    return suite


def load(args: list[str]) -> unittest.TestSuite:
    if args and args[0].endswith(".py") and Path(args[0]).is_file():
        return load_file(Path(args[0]))
    collected: list[unittest.TestSuite] = []

    class Collect:
        def run(self, test: unittest.TestSuite) -> unittest.TestResult:
            collected.append(test)
            return unittest.TestResult()

    unittest.main(module=None, argv=["unittest", *args], testRunner=Collect(), exit=False)
    return collected[0] if collected else unittest.TestSuite()


def write_report(out: Path, cases: list[ET.Element]) -> None:
    failures = sum(1 for case in cases if case.find("failure") is not None)
    errors = sum(1 for case in cases if case.find("error") is not None)
    suite = ET.Element("testsuite", name="unittest", tests=str(len(cases)), failures=str(failures), errors=str(errors))
    suite.extend(cases)
    root = ET.Element("testsuites")
    root.append(suite)
    out.parent.mkdir(parents=True, exist_ok=True)
    ET.ElementTree(root).write(out, encoding="utf-8", xml_declaration=True)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--seed", type=int)
    known, rest = parser.parse_known_args(argv)
    tests = flatten(load(rest))
    if known.seed is not None:
        random.Random(known.seed).shuffle(tests)
    result = JunitResult()
    for test in tests:
        test(result)
    write_report(known.out, result.cases)
    print(f"{result.testsRun} tests, {len(result.failures)} failed, {len(result.errors)} errors")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
