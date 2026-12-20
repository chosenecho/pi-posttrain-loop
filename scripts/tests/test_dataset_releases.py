"""Offline package contracts for the standalone CPT, SFT and CoT publishers."""
import io
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import publish_modelscope as base
import publish_modelscope_cpt as cpt
import publish_modelscope_cot as cot
import publish_modelscope_sft as sft


class DatasetReleases(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.release = self.root / "package"
        self.source("manifest", {})
        self.enterContext(patch.dict(os.environ, {}, clear=True))
        self.enterContext(redirect_stdout(io.StringIO()))

    def source(self, name, *rows):
        path = self.root / name
        path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        return str(path)

    def prepare(self, publisher, *extra):
        args = publisher.build_parser().parse_args([
            "prepare", "--release-dir", str(self.release), "--manifest", str(self.root / "manifest"), *extra,
        ])
        self.assertEqual(args.func(args), 0)
        sums = (self.release / "manifests/SHA256SUMS.txt").read_text(encoding="utf-8")
        expected = "".join(f"{base.sha256_file(self.release / rel)}  {rel}\n" for rel in publisher.CHECKSUM_FILES)
        self.assertEqual(sums, expected)
        upload = publisher.build_parser().parse_args([
            "upload", "--repo-id", "test/synthetic", "--release-dir", str(self.release), "--dry-run",
        ])
        self.assertEqual(upload.func(upload), 0)
        sdk = "modelscope.hub" if publisher in (cpt, cot) else "modelscope_hub"
        api = Mock()
        api.repo_exists.return_value = False
        api.create_repo.side_effect = FileExistsError
        modules = {
            sdk + ".api": SimpleNamespace(HubApi=Mock(return_value=api)),
            sdk + ".errors": SimpleNamespace(
                AlreadyExistsError=FileExistsError,
                HTTPError=RuntimeError,
            ),
        }
        with patch.dict(sys.modules, modules), patch.object(upload, "dry_run", False), patch.object(upload, "create", True):
            self.assertEqual(upload.func(upload), 0)
            api.create_repo.assert_called_once()
            api.upload_folder.assert_called_once()
            self.assertFalse(Path(api.upload_folder.call_args.kwargs["folder_path"]).exists())
        data = self.release / publisher.CHECKSUM_FILES[0]
        data.write_bytes(b" " + data.read_bytes())
        with self.assertRaisesRegex(base.ReleaseValidationError, "checksum_mismatch"):
            upload.func(upload)

    def cot_dialogue(self, *, thinking="inspect the two claims", answer="synthetic answer", history_thinking=False):
        history = "earlier synthetic answer"
        if history_thinking:
            history = f"{cot.THINK_OPEN}old reasoning{cot.THINK_CLOSE}\n\n{history}"
        return {
            "messages": [
                {"role": "user", "content": "first synthetic question"},
                {"role": "assistant", "content": history},
                {"role": "user", "content": "second synthetic question"},
                {
                    "role": "assistant",
                    "content": f"{cot.THINK_OPEN}{thinking}{cot.THINK_CLOSE}\n\n{answer}",
                },
            ]
        }

    def cot_database(self, path):
        with closing(sqlite3.connect(path)) as conn:
            conn.executescript("""
                CREATE TABLE materials(id);
                CREATE TABLE questions(id, material_id, task_spec_json);
                CREATE TABLE run_items(id, question_id);
                CREATE TABLE results(run_item_id, turn_count);
                CREATE TABLE turns(run_item_id, status, turn_no, passed_attempt_id);
                CREATE TABLE attempts(id, answer);
                CREATE TABLE runs(kind, status);
                CREATE TABLE attempt_tool_steps(tool_name, attempt_id);
                CREATE TABLE cot_runs(id);
                CREATE TABLE cot_traces(attempt_id, status, decision, reasoning);
                INSERT INTO cot_runs VALUES (1), (2);
                INSERT INTO cot_traces VALUES
                    (1, 'completed', 'pass', 'synthetic reasoning'),
                    (1, 'completed', 'reject', NULL),
                    (2, 'completed', 'reject', NULL);
            """)

    def test_cot_inline_contract_and_aggregate_summary(self):
        db = self.root / "cot.sqlite"
        self.cot_database(db)
        args = [
            "--db", str(db),
            "--train", self.source("cot-train", self.cot_dialogue()),
            "--val", self.source("cot-val", self.cot_dialogue(thinking="verify the synthetic answer")),
        ]
        self.prepare(cot, *args)

        summary = json.loads((self.release / "manifests/db-state-summary.json").read_text(encoding="utf-8"))
        self.assertEqual(summary["schema"], "pi-posttrain-loop.cot-db-state-summary.v1")
        self.assertEqual(summary["cot"], {"passedUniqueAttempts": 1, "cotRunsCount": 2})
        packaged = json.loads((self.release / "data/cot/train.jsonl").read_text(encoding="utf-8"))
        self.assertIn(cot.THINK_OPEN, packaged["messages"][-1]["content"])
        self.assertNotIn(cot.THINK_OPEN, packaged["messages"][1]["content"])

    def test_cot_rejects_non_target_reasoning_and_malformed_final_block(self):
        cases = [
            ("history", self.cot_dialogue(history_thinking=True), "history_reasoning_present"),
            ("duplicate", self.cot_dialogue(thinking=f"one{cot.THINK_CLOSE}\n\n{cot.THINK_OPEN}two"),
             "invalid_think_block"),
            ("missing_answer", self.cot_dialogue(answer=""), "missing_final_answer"),
        ]
        for name, row, reason in cases:
            with self.subTest(name=name):
                path = Path(self.source(name, row))
                with self.assertRaisesRegex(base.ReleaseValidationError, reason):
                    cot.validate_cot_jsonl(path, name)

    def test_cpt_cluster_boundary(self):
        row = dict(text="one", source="fixture", view="v0_source", tier="A",
                   video_id="video", cluster_id="a", est_tokens=3)
        args = ["--train", self.source("train", row), "--heldout", self.source("heldout", row)]
        with self.assertRaisesRegex(base.ReleaseValidationError, "cluster_overlap_leakage"):
            self.prepare(cpt, *args)
        self.source("heldout", dict(row, cluster_id="b", text="two"))
        self.prepare(cpt, *args)

    def test_sft_drops_private_assistant_output(self):
        db = self.root / "synthetic.sqlite"
        with closing(sqlite3.connect(db)) as conn:
            conn.executescript("""
                CREATE TABLE materials(id);
                CREATE TABLE questions(id, material_id, task_spec_json);
                CREATE TABLE run_items(id, question_id);
                CREATE TABLE results(run_item_id, turn_count);
                CREATE TABLE turns(run_item_id, status, turn_no, passed_attempt_id);
                CREATE TABLE attempts(id, answer);
                CREATE TABLE runs(kind, status);
                CREATE TABLE attempt_tool_steps(tool_name, attempt_id);
            """)
        def dialogue(answer):
            return {"messages": [{"role": "user", "content": "question"}, {"role": "assistant", "content": answer}]}
        self.prepare(sft, "--db", str(db), "--train", self.source("train", dialogue("safe"), dialogue("test@example.com")),
                     "--self-cognition", self.source("self", dialogue("synthetic")))
        self.assertEqual(json.loads((self.release / "data/sft/train.jsonl").read_text(encoding="utf-8")), dialogue("safe"))
