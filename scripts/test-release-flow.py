"""Contract tests for release-flow.py; no network or publishing is performed."""

import copy
import importlib.util
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest


MODULE_PATH = Path(__file__).with_name("release-flow.py")


def load_release_flow():
    spec = importlib.util.spec_from_file_location("release_flow", MODULE_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ValidateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = load_release_flow()

    def setUp(self):
        self.ci = {
            "ok": True,
            "command": "ci",
            "branch": "ci/20261222T000000Z-0123456789ab",
            "commit": "0123456789abcdef" * 2 + "01234567",
            "sourceHash": "abcdef0123456789" * 4,
        }
        self.neo = {
            "ok": True,
            "health": "ready",
            "tests": "passed",
            "sourceHash": self.ci["sourceHash"],
        }
        self.run = {
            "status": "completed",
            "conclusion": "success",
            "headSha": self.ci["commit"],
            "headBranch": self.ci["branch"],
            "event": "push",
        }

    def test_valid_evidence_returns_none(self):
        self.assertIsNone(self.module.validate(self.ci, self.neo, self.run))

    def test_invalid_fields_are_rejected(self):
        cases = {
            "ci": {
                "ok": [False, None, 1, "true"],
                "command": ["push", "", None],
                "branch": ["main", "ci/", "ci/bad branch", "ci/../main", None],
                "commit": ["a" * 39, "a" * 41, "g" * 40, "", None],
                "sourceHash": ["a" * 63, "a" * 65, "g" * 64, "", None],
            },
            "neo": {
                "ok": [False, None, 1, "true"],
                "health": ["failed", "not_checked", None],
                "tests": ["failed", "not_run", None],
                "sourceHash": ["0" * 64, "", None],
            },
            "run": {
                "status": ["queued", "in_progress", None],
                "conclusion": ["failure", "cancelled", None],
                "headSha": ["0" * 40, "", None],
                "headBranch": ["ci/another", "main", None],
                "event": ["pull_request", "workflow_dispatch", None],
            },
        }
        for document, fields in cases.items():
            for field, invalid_values in fields.items():
                for value in invalid_values:
                    with self.subTest(document=document, field=field, value=value):
                        ci, neo, run = copy.deepcopy((self.ci, self.neo, self.run))
                        {"ci": ci, "neo": neo, "run": run}[document][field] = value
                        with self.assertRaises(ValueError):
                            self.module.validate(ci, neo, run)

    def test_compact_promotion_evidence_preserves_values_from_old_state(self):
        with TemporaryDirectory() as directory:
            original = Path(directory) / "neo.json"
            handoff = Path(directory) / "neo-promote.json"
            self.module.save(original, self.neo)
            before = original.read_text()
            self.assertIn('"ok": true', before)
            self.module.save(handoff, self.module.load(original), compact=True)
            self.assertIn('"ok":true', handoff.read_text())
            self.assertIn(f'"sourceHash":"{self.neo["sourceHash"]}"', handoff.read_text())
            self.assertEqual(self.module.load(handoff), self.neo)
            self.assertEqual(original.read_text(), before)

    def test_full_suite_on_neo_runs_before_anything_is_pushed(self):
        with TemporaryDirectory() as directory:
            state = Path(directory)
            ok = ["python3", "-c", "print('{\"ok\":true}')"]
            mark = state / "pushed"
            push = ["python3", "-c", f"open({str(mark)!r},'w'); print('{{\"ok\":true}}')"]
            with self.assertRaises(ValueError):
                self.module.verify_both(state, push, ["false"], "full")
            self.assertFalse(mark.exists())
            self.assertEqual(self.module.verify_both(state, push, ok, "full"), ({"ok": True}, {"ok": True}))
            self.assertTrue(mark.exists())

    def test_missing_required_fields_are_rejected(self):
        required = {
            "ci": ("ok", "command", "branch", "commit", "sourceHash"),
            "neo": ("ok", "health", "tests", "sourceHash"),
            "run": ("status", "conclusion", "headSha", "headBranch", "event"),
        }
        for document, fields in required.items():
            for field in fields:
                with self.subTest(document=document, field=field):
                    ci, neo, run = copy.deepcopy((self.ci, self.neo, self.run))
                    del {"ci": ci, "neo": neo, "run": run}[document][field]
                    with self.assertRaises(ValueError):
                        self.module.validate(ci, neo, run)


if __name__ == "__main__":
    unittest.main()
