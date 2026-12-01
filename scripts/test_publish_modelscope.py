"""Offline privacy regressions using synthetic release packages and a stub SDK."""
from __future__ import annotations

import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import types
import unittest
from unittest import mock

import publish_modelscope as publish


class PublishPrivacyTests(unittest.TestCase):
    def setUp(self):
        self.environment = mock.patch.dict(os.environ, {}, clear=True)
        self.environment.start()
        self.addCleanup(self.environment.stop)
        self.temporary = tempfile.TemporaryDirectory(prefix="publish-privacy-test-")
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.root = self.base / "release"
        self.package(self.root)
        self.remote_events = []

    def write_json(self, path, value):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value, ensure_ascii=False) + "\n", encoding="utf-8")

    def package(self, root):
        cot = {"messages": [{"role": "user", "content": "问题"},
                            {"role": "assistant", "content": "<think>先检查。</think>回答。"}]}
        evaluation = {"difficulty": "hard", "expectedBehavior": "answer", "itemKey": "probe:1",
                      "messages": [{"role": "user", "content": r"比较 $x \neq y$ 与 $\frac{a}{b}$。"},
                                   {"role": "assistant", "content": "说明差异。"}],
                      "persona": "学者", "probeType": "adversarial", "rubrics": {"criteria": "准确"},
                      "videoKey": "BV1fixture"}
        for rel in publish.RELEASE_FILES:
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            if rel.endswith(".jsonl"):
                self.write_json(path, cot if "cot_sft" in rel else evaluation)
            elif rel.endswith(".json"):
                self.write_json(path, {})
            else:
                path.write_text("Synthetic package <your-namespace>/<dataset-name>\n", encoding="utf-8")
        self.rehash(root)

    def rehash(self, root):
        for manifest, mappings in (
            ("manifests/cot-sft-manifest.json", {"outSha256": "data/cot_sft/train.jsonl", "valSha256": "data/cot_sft/val.jsonl"}),
            ("manifests/adv-main-v1.manifest.json", {"sha256": "data/eval/adv-main-v1.jsonl"}),
            ("manifests/trap-main-v1.manifest.json", {"sha256": "data/eval/trap-main-v1.jsonl"}),
        ):
            value = json.loads((root / manifest).read_text(encoding="utf-8"))
            value.update({key: publish.sha256_file(root / rel) for key, rel in mappings.items()})
            self.write_json(root / manifest, value)
        sums = "".join(f"{publish.sha256_file(root / rel)}  {rel}\n" for rel in publish.CHECKSUM_FILES)
        (root / publish.RELEASE_FILES[-1]).write_text(sums, encoding="utf-8")

    def args(self, root=None):
        argv = ["upload", "--repo-id", "fixture/dataset", "--release-dir", str(root or self.root),
                "--token", "fixture-upload-key", "--create"]
        return publish.build_parser().parse_args(argv)

    def sdk(self):
        parent = self

        class HubApi:
            def __init__(self, **kwargs):
                parent.remote_events.append("construct")

            def create_repo(self, **kwargs):
                parent.remote_events.append("create")

            def upload_folder(self, **kwargs):
                root = Path(kwargs["folder_path"])
                files = sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())
                parent.remote_events.append({"files": files, "root": root, "ignore": kwargs["ignore_patterns"],
                                             "readme": (root / "README.md").read_text(encoding="utf-8")})

        api = types.ModuleType("modelscope_hub.api")
        api.HubApi = HubApi
        errors = types.ModuleType("modelscope_hub.errors")
        errors.AlreadyExistsError = type("AlreadyExistsError", (Exception,), {})
        return mock.patch.dict("sys.modules", {"modelscope_hub": types.ModuleType("modelscope_hub"),
                                               "modelscope_hub.api": api, "modelscope_hub.errors": errors})

    def test_cache_is_local_only_and_upload_uses_private_nine_file_snapshot(self):
        (self.root / publish.CACHE_NAME).write_text("local cache synthetic key", encoding="utf-8")
        before = (self.root / "README.md").read_bytes()
        with self.sdk(), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(publish.cmd_upload(self.args()), 0)
        event = self.remote_events[-1]
        self.assertEqual(event["files"], sorted(publish.RELEASE_FILES))
        self.assertNotEqual(event["root"], self.root)
        self.assertFalse(event["root"].exists())
        self.assertIn(publish.CACHE_NAME, event["ignore"])
        self.assertIn("fixture/dataset", event["readme"])
        self.assertEqual((self.root / "README.md").read_bytes(), before)

    def prepare_args(self, target):
        return publish.build_parser().parse_args([
            "prepare", "--release-dir", str(target),
            "--cot-train", str(self.root / "data/cot_sft/train.jsonl"),
            "--cot-val", str(self.root / "data/cot_sft/val.jsonl"),
            "--cot-manifest", str(self.root / "manifests/cot-sft-manifest.json"),
            "--eval-adv", str(self.root / "data/eval/adv-main-v1.jsonl"),
            "--eval-adv-manifest", str(self.root / "manifests/adv-main-v1.manifest.json"),
            "--eval-trap", str(self.root / "data/eval/trap-main-v1.jsonl"),
            "--eval-trap-manifest", str(self.root / "manifests/trap-main-v1.manifest.json"),
        ])

    def test_upload_rejects_changed_data_before_contacting_the_sdk(self):
        path = self.root / "data/cot_sft/train.jsonl"
        row = path.read_text(encoding="utf-8")
        path.write_text(row + row, encoding="utf-8")
        with self.sdk(), self.assertRaisesRegex(publish.ReleaseValidationError, "checksum"):
            publish.cmd_upload(self.args())
        self.assertEqual(self.remote_events, [])

    def test_prepare_then_upload_rechecks_privacy_even_with_valid_hashes(self):
        target = self.base / "prepared"
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(publish.cmd_prepare(self.prepare_args(target)), 0)
        secret = "sk-" + "synthetic" * 5
        path = target / "data/eval/trap-main-v1.jsonl"
        row = json.loads(path.read_text(encoding="utf-8"))
        row["messages"][1]["content"] = secret
        self.write_json(path, row)
        self.rehash(target)
        with self.sdk(), self.assertRaisesRegex(publish.ReleaseValidationError, "credential") as caught:
            publish.cmd_upload(self.args(target))
        self.assertNotIn(secret, str(caught.exception))
        self.assertEqual(self.remote_events, [])

    def test_review_applies_only_to_the_approved_contact_text(self):
        path = self.root / "README.md"
        contact = "Public contact fixture@example.test"
        path.write_text(contact + "\n", encoding="utf-8")
        review = self.base / "review.json"
        self.write_json(review, {"version": 1, "approvals": [{
            "file": "README.md", "line": 1, "field": "$", "category": "email",
            "sha256": publish.value_fingerprint(contact), "reason": "Public contact reviewed",
        }]})
        publish.validate_release(self.root, review_path=str(review))
        path.write_text("New contact changed@example.test\n", encoding="utf-8")
        with self.assertRaisesRegex(publish.ReleaseValidationError, "email"):
            publish.validate_release(self.root, review_path=str(review))


if __name__ == "__main__":
    unittest.main()
