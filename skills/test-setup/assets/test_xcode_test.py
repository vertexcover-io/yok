"""Run: python3 test_xcode_test.py"""
from __future__ import annotations

import sys
import time
import unittest

from xcode_test import describe, no_results, only_testing, run_xcodebuild


def summary(total: int, failed: int = 0, failures: list | None = None) -> dict:
    return {"totalTestCount": total, "passedTests": total - failed, "failedTests": failed, "testFailures": failures or []}


class XcodeTestTest(unittest.TestCase):
    def test_a_file_selects_the_type_named_after_it(self) -> None:
        self.assertEqual(only_testing("ShopTests", "ShopTests/Cart/CartTests.swift"), "ShopTests/CartTests")
        self.assertEqual(only_testing("ShopTests", None), "ShopTests")

    def test_a_run_passes_only_with_tests_and_no_failure(self) -> None:
        all_skipped = {**summary(2), "passedTests": 0}
        cases = [(summary(2), True), (summary(0), False), (summary(2, failed=1), False), (all_skipped, False)]
        for given, passed in cases:
            with self.subTest(given=given):
                self.assertEqual(describe(given, "ShopTests")[1], passed)

    def test_each_failure_is_named(self) -> None:
        failure = {"testIdentifierString": "CartTests/total()", "failureText": "5 == 6"}
        self.assertIn("CartTests/total(): 5 == 6", describe(summary(1, 1, [failure]), "ShopTests")[0])

    def test_unreadable_results_show_the_tools_own_error(self) -> None:
        message = no_results("ShopTests", 65, "warning: x\nerror: unknown subcommand 'test-results'\n")
        self.assertIn("xcodebuild exit 65", message)
        self.assertIn("unknown subcommand 'test-results'", message)

    def test_the_deadline_stops_a_run_that_does_not_end(self) -> None:
        started = time.monotonic()
        self.assertIsNone(run_xcodebuild([sys.executable, "-c", "import time; time.sleep(60)"], 1))
        self.assertLess(time.monotonic() - started, 10)

    def test_a_run_that_ends_hands_back_its_exit_code(self) -> None:
        self.assertEqual(run_xcodebuild([sys.executable, "-c", "raise SystemExit(3)"], 10), 3)


if __name__ == "__main__":
    unittest.main()
