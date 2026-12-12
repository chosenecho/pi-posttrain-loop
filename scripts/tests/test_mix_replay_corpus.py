import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS_CPT_DIR = Path(__file__).resolve().parents[1] / "cpt"
if str(SCRIPTS_CPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_CPT_DIR))

import mix_replay_corpus as mixer  # noqa: E402


class MixReplayCorpusTests(unittest.TestCase):
    def test_replay_preflight_preserves_files(self) -> None:
        for case in ("missing", "train", "manifest", "domain", "alias", "replay", "database"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                domain = root / "domain"
                domain.write_text(json.dumps({"text": "domain " * 50}) + "\n", encoding="utf-8")
                replay = root / "replay"
                replay.write_bytes(b"")
                train = root / "train"
                train.write_bytes(b"keep")
                (root / "alias").hardlink_to(domain)
                before = {p: p.read_bytes() for p in root.iterdir()}
                error = FileNotFoundError if case == "missing" else ValueError
                with self.assertRaisesRegex(error, "heldout|output_path_conflict"):
                    mixer.mix_replay_corpus(
                        domain_jsonl=domain, out_train=train, out_general_val=root / case,
                        out_manifest=root / "manifest",
                        replay_specs=[mixer.ReplaySourceSpec("x", 1, local_path=replay)],
                        heldout_jsonl=root / "absent" if case == "missing" else None,
                        cpt_db=root / "database" if case == "database" else None,
                    )
                self.assertEqual(before, {p: p.read_bytes() for p in root.iterdir()})

    def test_13gram_decontamination_catches_cjk_and_english_overlap(self) -> None:
        idx = mixer.ThirteenGramIndex(n=13)
        idx.add_text("实践唯物主义不是静态客观实存，而是人类劳动生产活动本身及其成果。")
        idx.add_text("The quick brown fox jumps over the lazy dog inside a quiet philosophical library today.")

        # Exact CJK 13-gram overlap (even with different punctuation/whitespace)
        self.assertTrue(idx.is_contaminated("无关前缀：实践唯物主义不是静态客观实存而是人类劳动，无关后缀"))
        # Clean CJK text
        self.assertFalse(idx.is_contaminated("完全不同的中文段落，讨论几何光学与电磁场方程的边界条件。"))

        # Exact English 13-word-gram overlap (case-insensitive)
        self.assertTrue(
            idx.is_contaminated(
                "Intro: the quick brown fox jumps over the lazy dog inside a quiet philosophical library!"
            )
        )
        # Clean English text
        self.assertFalse(idx.is_contaminated("A totally distinct sentence discussing distributed consensus protocols."))

    def test_mix_replay_decontaminates_splits_val_and_records_sqlite_audit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            domain_path = root / "weimingzi-domain.train.jsonl"
            heldout_path = root / "weimingzi-heldout.jsonl"
            bench_path = root / "ceval-sample.jsonl"
            zh_replay = root / "zh-replay.jsonl"
            en_replay = root / "en-replay.jsonl"
            out_train = root / "mix-v1.train.jsonl"
            out_val = root / "mix-v1.general-val.jsonl"
            out_manifest = root / "mix-v1.manifest.json"
            db_path = root / "weimingzi-cpt.sqlite"

            # Create minimal export_runs table matching CptStore schema v2
            conn = sqlite3.connect(str(db_path))
            conn.executescript(
                """
                CREATE TABLE export_runs (
                  id INTEGER PRIMARY KEY AUTOINCREMENT,
                  run_id INTEGER,
                  export_kind TEXT NOT NULL CHECK(export_kind IN ('domain', 'heldout', 'mix')),
                  output_path TEXT NOT NULL,
                  manifest_path TEXT,
                  output_sha256 TEXT NOT NULL,
                  record_count INTEGER NOT NULL,
                  total_chars INTEGER NOT NULL,
                  est_tokens INTEGER NOT NULL,
                  filter_policy_json TEXT NOT NULL,
                  stats_json TEXT NOT NULL,
                  created_at TEXT NOT NULL
                );
                """
            )
            conn.close()

            # Write domain samples
            domain_rows = [
                {
                    "text": f"垂类核心理论文本第{i}篇：实践唯物主义强调历史主体的能动生产与社会关系重构。" * 5,
                    "source": "weimingzi",
                    "view": "v1_essay",
                    "tier": "A",
                    "cluster_id": f"c_train_{i}",
                }
                for i in range(4)
            ]
            domain_path.write_text(
                "\n".join(json.dumps(r, ensure_ascii=False) for r in domain_rows) + "\n",
                encoding="utf-8",
            )

            # Write heldout & benchmark decontamination targets
            heldout_secret = "这是留出集独有的验证句子用于测试十三元组精确去污染机制是否生效。"
            heldout_path.write_text(
                json.dumps({"text": heldout_secret}, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )
            bench_secret = "Which German philosopher introduced the categorical imperative in modern deontological ethics theory today?"
            bench_path.write_text(
                json.dumps({"question": bench_secret}, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )

            # Write local replay files (including 1 heldout-contaminated CJK doc & 1 benchmark-contaminated EN doc)
            zh_docs = [
                {"text": "前缀污染测试：" + heldout_secret + "这是一段足够长以满足最小字数要求的中文污染样本。" * 5}
            ] + [
                {"text": f"干净的中文社科回放语料编号{i}：历史制度变迁与经济社会结构分析需要长期实证材料支撑。" * 4}
                for i in range(25)
            ]
            zh_replay.write_text(
                "\n".join(json.dumps(r, ensure_ascii=False) for r in zh_docs) + "\n",
                encoding="utf-8",
            )

            en_docs = [
                {
                    "text": f"Contaminated exam snippet: {bench_secret} "
                    + "Extra padding words to exceed minimum document character threshold cleanly. " * 3
                }
            ] + [
                {
                    "text": f"Clean English educational document {i}: "
                    + "Thermodynamics and statistical mechanics bridge microscopic particle dynamics with macroscopic laws. " * 3
                }
                for i in range(25)
            ]
            en_replay.write_text(
                "\n".join(json.dumps(r, ensure_ascii=False) for r in en_docs) + "\n",
                encoding="utf-8",
            )

            specs = [
                mixer.parse_local_replay_spec(f"cci3_hq={zh_replay}:0.6:zh"),
                mixer.parse_local_replay_spec(f"fineweb_edu={en_replay}:0.4:en"),
            ]

            manifest = mixer.mix_replay_corpus(
                domain_jsonl=domain_path,
                out_train=out_train,
                out_general_val=out_val,
                out_manifest=out_manifest,
                replay_specs=specs,
                heldout_jsonl=heldout_path,
                decontam_files=[bench_path],
                domain_ratio=0.25,
                val_tokens=500,
                seed=42,
                cpt_db=db_path,
            )

            self.assertEqual(manifest["framework"], "ms-swift")
            self.assertEqual(manifest["stats"]["total_decontaminated"], 2)
            self.assertEqual(manifest["stats"]["by_replay_source"]["cci3_hq"]["decontaminated"], 1)
            self.assertEqual(manifest["stats"]["by_replay_source"]["fineweb_edu"]["decontaminated"], 1)
            self.assertGreater(manifest["stats"]["general_val_records"], 0)
            self.assertIn("swift pt", manifest["datasetFormat"]["run1CommandHint"])

            # Verify train and general-val are strictly disjoint and uncontaminated
            train_texts = [json.loads(line)["text"] for line in out_train.read_text(encoding="utf-8").splitlines() if line]
            val_texts = [json.loads(line)["text"] for line in out_val.read_text(encoding="utf-8").splitlines() if line]
            self.assertEqual(len(set(train_texts) & set(val_texts)), 0)
            for t in train_texts + val_texts:
                self.assertNotIn(heldout_secret, t)
                self.assertNotIn(bench_secret, t)

            # Verify SQLite export_runs audit row
            conn = sqlite3.connect(str(db_path))
            row = conn.execute("SELECT export_kind, record_count FROM export_runs").fetchone()
            conn.close()
            self.assertEqual(row[0], "mix")
            self.assertEqual(row[1], len(train_texts))


if __name__ == "__main__":
    unittest.main()
