"""Offline package contracts for the standalone CPT and SFT publishers."""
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
        sdk = "modelscope.hub" if publisher is cpt else "modelscope_hub"
        api = Mock()
        modules = {
            sdk + ".api": SimpleNamespace(HubApi=Mock(return_value=api)),
            sdk + ".errors": SimpleNamespace(AlreadyExistsError=FileExistsError),
        }
        with patch.dict(sys.modules, modules), patch.object(upload, "dry_run", False):
            self.assertEqual(upload.func(upload), 0)
            api.upload_folder.assert_called_once()
            self.assertFalse(Path(api.upload_folder.call_args.kwargs["folder_path"]).exists())
        data = self.release / publisher.CHECKSUM_FILES[0]
        data.write_bytes(b" " + data.read_bytes())
        with self.assertRaisesRegex(base.ReleaseValidationError, "checksum_mismatch"):
            upload.func(upload)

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
