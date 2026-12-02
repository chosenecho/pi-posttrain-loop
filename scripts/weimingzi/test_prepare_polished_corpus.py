from __future__ import annotations

import csv
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import prepare_polished_corpus as mod


def write_csv(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fieldnames = [
        "video_id", "upload_date", "title", "duration_sec", "source_url",
        "source_txt_rel_path", "polished_md_rel_path", "status", "model_id",
        "input_chars", "output_chars", "audit_findings", "revision_applied", "updated_at",
    ]
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        for row in rows:
            writer.writerow({k: row.get(k, "") for k in fieldnames})


class PreparePolishedCorpusTests(unittest.TestCase):
    def _build_fixture(self, root: Path) -> None:
        base_lecture = (
            "辩证法不是机械的套话，而是从具体的历史条件和主体实践出发去分析矛盾如何展开。"
            "当我们讨论现代性、主体性与社会结构时，不能把抽象概念直接套在现实头上，"
            "必须考察生产关系、象征秩序和日常经验之间的张力。很多初学者喜欢背诵现成结论，"
            "却忽略了前提条件和适用边界，这恰恰违背了批判思考的基本方法。"
            "进一步说，一个理论框架是否有解释力，要看它能否在复杂反例面前保持内在连贯，"
            "并指出新的观察维度，而不是靠情绪化修辞掩盖逻辑漏洞。"
        ) * 4  # ~760 chars

        # 1. Multi-P Bilibili video (clean)
        p1_rel = "data/polished/bili_23191782/2021-01-01 - 课程一 [BV1111111111_p1].md"
        p2_rel = "data/polished/bili_23191782/2021-01-01 - 课程一 [BV1111111111_p2].md"
        (root / p1_rel).parent.mkdir(parents=True, exist_ok=True)
        (root / p1_rel).write_text("\ufeff# 课程一\n\n" + base_lecture + "\r\n", encoding="utf-8")
        (root / p2_rel).write_text("# 课程一\n\n" + "第二部分继续讨论实践与认识的双向转化机制。" * 30 + "\n", encoding="utf-8")

        # 2. Duplicate path collision within same BV (mirrors BV19h411Y7bv_p1/p2)
        dup_path_rel = "data/polished/bili_23191782/2021-05-24 - 致分哲小将.md"
        (root / dup_path_rel).write_text("# 致分哲小将\n\n" + "分析哲学与欧陆哲学的方法差异体现在语言与历史维度。" * 25 + "\n", encoding="utf-8")

        # 3. Short noise video (< 300 chars)
        short_rel = "data/polished/bili_23191782/2022-01-01 - 通知 [BV3333333333].md"
        (root / short_rel).write_text("# 通知\n\n今晚八点直播，欢迎大家准时来看。\n", encoding="utf-8")

        # 4. Full livestream on Bilibili (warning) vs clean YouTube reupload (near-duplicate) + Bilibili clip (subset)
        topics = [
            "存在论与纯有纯无的辩证过渡以及开端问题的内在张力分析",
            "定在与质的规定性如何通过否定与界限确立自身边界结构",
            "恶无限与真无限在历史进程和主体实践中的根本区别说明",
            "本质论中的反思规定、同一性与差异性以及矛盾的展开逻辑",
            "根据律、实存条件与现象界背后的结构性因果链条剖析",
            "现实性与可能性在具体历史情势里的相互转化与偶然性",
            "概念论里的普遍性、特殊性与个别性三段论推演机制",
            "机械性、化学性与目的性三种客观性形态的层级跃迁",
            "主观精神、客观精神与绝对精神在法哲学体系里的位置",
            "市民社会、劳动分工、欲望体系与伦理国家的辩证张力",
            "康德先验统觉、知性范畴与物自体不可知论的批判继承",
            "费希特自我设定非我以及行动哲学对现代主体观的塑造",
            "谢林同一哲学、自然哲学与先验观念论体系的对称架构",
            "马克思手稿里的异化劳动、对象化生产与类本质的重新奠基",
            "政治经济学批判中的商品拜物教、价值形式与资本循环",
            "齐泽克象征界、想象界、实在界与意识形态幻象穿越路径",
            "拉康大他者、对象小a、欲望图式与主体匮乏的临床结构",
            "巴迪欧事件哲学、真理程序与忠实主体的政治本体论考察",
            "卢卡奇物化意识、总体性视角与阶级意识的历史生成条件",
            "葛兰西文化领导权、阵地战运动战与有机知识分子的职能",
            "阿多诺否定辩证法、文化工业批判与审美救赎的内在悖论",
            "本雅明机械复制时代的灵韵消逝、救赎历史观与拱廊计划",
            "福柯规训权力、生命政治、知识型断裂与话语实践考古学",
            "德勒兹差异与重复、无器官身体、块茎网络与游牧思想地图",
            "斯宾诺莎实体一元论、情感几何学与必然性认知中的自由",
        ]
        livestream_sections = [
            f"段落{idx:02d}围绕{topic}展开细致辨析，举出具体文本章节{idx}、历史案例{idx}与当代现实参照{idx}，说明理论边界与反例条件{idx}。"
            for idx, topic in enumerate(topics, start=1)
        ]
        livestream_body = "\n\n".join(livestream_sections)
        bili_live_rel = "data/polished/bili_23191782/2023-03-01 - 黑格尔直播 [BV4444444444].md"
        (root / bili_live_rel).write_text("# 黑格尔直播\n\n" + livestream_body + "\n", encoding="utf-8")

        # YouTube reupload with slightly different title & punctuation, status=completed (should win as primary over warning)
        yt_reupload_rel = "data/polished/yt_wujixuanshi/2023-03-02 - Hegel Live [ytVid000001].md"
        (root / yt_reupload_rel).parent.mkdir(parents=True, exist_ok=True)
        (root / yt_reupload_rel).write_text(
            "# Hegel Live\n\n" + livestream_body.replace("。", "！", 5) + "\n",
            encoding="utf-8",
        )

        # Shorter highlight clip of the livestream on Bilibili (6 of 25 distinct sections => ~450 chars >= 400, ~24% Jaccard < 0.30, ~99% containment)
        clip_rel = "data/polished/bili_23191782/2023-03-05 - 黑格尔切片 [BV5555555555].md"
        (root / clip_rel).write_text(
            "# 黑格尔切片\n\n" + "\n\n".join(livestream_sections[:6]) + "\n",
            encoding="utf-8",
        )

        write_csv(
            root / "catalog" / "polished_bili_23191782.csv",
            [
                {
                    "video_id": "BV1111111111_p1", "upload_date": "2021-01-01", "title": "课程一 p1",
                    "duration_sec": "600", "polished_md_rel_path": p1_rel, "status": "completed",
                    "input_chars": "800", "output_chars": "760",
                },
                {
                    "video_id": "BV1111111111_p2", "upload_date": "2021-01-01", "title": "课程一 p2",
                    "duration_sec": "500", "polished_md_rel_path": p2_rel, "status": "completed",
                    "input_chars": "700", "output_chars": "660",
                },
                {
                    "video_id": "BV2222222222_p1", "upload_date": "2021-05-24", "title": "致分哲小将 p1",
                    "duration_sec": "300", "polished_md_rel_path": dup_path_rel, "status": "completed",
                    "input_chars": "650", "output_chars": "600",
                },
                {
                    "video_id": "BV2222222222_p2", "upload_date": "2021-05-24", "title": "致分哲小将 p2",
                    "duration_sec": "300", "polished_md_rel_path": dup_path_rel, "status": "completed",
                    "input_chars": "650", "output_chars": "600",
                },
                {
                    "video_id": "BV3333333333", "upload_date": "2022-01-01", "title": "通知",
                    "duration_sec": "15", "polished_md_rel_path": short_rel, "status": "completed",
                    "input_chars": "30", "output_chars": "25",
                },
                {
                    "video_id": "BV4444444444", "upload_date": "2023-03-01", "title": "黑格尔直播",
                    "duration_sec": "3600", "polished_md_rel_path": bili_live_rel, "status": "completed_with_failures",
                    "input_chars": "1500", "output_chars": "1400",
                },
                {
                    "video_id": "BV5555555555", "upload_date": "2023-03-05", "title": "黑格尔切片",
                    "duration_sec": "400", "polished_md_rel_path": clip_rel, "status": "completed",
                    "input_chars": "650", "output_chars": "630",
                },
            ],
        )
        write_csv(
            root / "catalog" / "polished_yt_wujixuanshi.csv",
            [
                {
                    "video_id": "ytVid000001", "upload_date": "2023-03-02", "title": "Hegel Live",
                    "duration_sec": "3600", "polished_md_rel_path": yt_reupload_rel, "status": "completed",
                    "input_chars": "1500", "output_chars": "1400",
                },
            ],
        )

    def test_end_to_end_layer0_dedup_clustering_and_no_split(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            archive_root = Path(tmp) / "archive"
            out_dir = Path(tmp) / "layer0_out"
            self._build_fixture(archive_root)

            meta = mod.prepare_polished_corpus(archive_root, out_dir, min_chars=300)

            self.assertEqual(meta["split_status"], "unassigned")
            self.assertEqual(meta["raw_records"], 8)
            self.assertEqual(meta["dropped_intra_video_records"], 1)
            self.assertEqual(meta["video_units"], 6)
            self.assertEqual(meta["excluded_short_units"], 1)
            self.assertEqual(meta["admitted_units"], 5)
            self.assertEqual(meta["multi_member_clusters"], 1)
            self.assertEqual(meta["cross_platform_clusters"], 1)
            self.assertEqual(meta["primary_units"], 3)
            self.assertEqual(meta["secondary_cluster_units"], 2)

            # Inspect SQLite and ensure clean closure (Windows tempdir safety)
            conn = sqlite3.connect(str(out_dir / "layer0.sqlite"))
            try:
                units = {
                    row[0]: {
                        "part_count": row[1],
                        "quality_tier": row[2],
                        "admission_status": row[3],
                        "cluster_id": row[4],
                        "cluster_role": row[5],
                        "split_status": row[6],
                        "corpus_dir": row[7],
                    }
                    for row in conn.execute(
                        "SELECT video_key, part_count, quality_tier, admission_status, cluster_id, cluster_role, split_status, canonical_corpus_dir FROM video_units"
                    )
                }
                dropped = conn.execute(
                    "SELECT raw_video_id, dedup_status FROM raw_records WHERE dedup_status != 'kept'"
                ).fetchall()
            finally:
                conn.close()

            self.assertEqual(dropped, [("BV2222222222_p2", "dropped_duplicate_path")])
            self.assertEqual(units["BV1111111111"]["part_count"], 2)
            self.assertEqual(units["BV2222222222"]["part_count"], 1)
            self.assertEqual(units["BV3333333333"]["admission_status"], "excluded_short")
            self.assertEqual(units["BV3333333333"]["corpus_dir"], "")

            # All three Hegel versions share one cluster; clean full YouTube version wins primary
            hegel_cluster = units["youtube/ytVid000001"]["cluster_id"]
            self.assertEqual(hegel_cluster, "cluster:youtube/ytVid000001")
            self.assertEqual(units["BV4444444444"]["cluster_id"], hegel_cluster)
            self.assertEqual(units["BV5555555555"]["cluster_id"], hegel_cluster)
            self.assertEqual(units["youtube/ytVid000001"]["cluster_role"], "primary")
            self.assertEqual(units["BV4444444444"]["cluster_role"], "duplicate_member")
            self.assertEqual(units["BV5555555555"]["cluster_role"], "subset_member")

            for u in units.values():
                self.assertEqual(u["split_status"], "unassigned")

            # Materialized synth-compatible corpus files
            self.assertTrue((out_dir / "corpus" / "by_bv" / "BV1111111111" / "P001.md").is_file())
            self.assertTrue((out_dir / "corpus" / "by_bv" / "BV1111111111" / "P002.md").is_file())
            self.assertTrue((out_dir / "corpus" / "by_bv" / "BV2222222222" / "P001.md").is_file())
            self.assertTrue((out_dir / "corpus" / "youtube" / "ytVid000001" / "P001.md").is_file())
            self.assertFalse((out_dir / "corpus" / "by_bv" / "BV3333333333").exists())
            self.assertFalse((out_dir / "corpus" / "by_bv" / "BV4444444444").exists())
            self.assertFalse((out_dir / "corpus" / "by_bv" / "BV5555555555").exists())

            # Report and clusters.json exist and parse cleanly
            clusters_payload = json.loads((out_dir / "clusters.json").read_text(encoding="utf-8"))
            self.assertEqual(len(clusters_payload["multi_member_clusters"]), 1)
            report = (out_dir / "REPORT.md").read_text(encoding="utf-8")
            self.assertIn("unassigned", report)
            self.assertIn("cluster:youtube/ytVid000001", report)

    def test_warning_full_livestream_beats_clean_short_clip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            archive_root = Path(tmp) / "archive"
            out_dir = Path(tmp) / "out"
            phrases = [
                "现代教育制度的筛选机制与工业化劳动分工之间的深层咬合关系",
                "物质生产部门与象征符号产业在剩余价值分配上的结构错位",
                "政治精英话语体系在危机时期如何重构合法性与共识边界",
                "青年群体面对学历贬值时的个体策略与集体行动困境辨析",
                "基础科研投入周期与短期资本回报考核标准之间的天然矛盾",
                "基层治理实践中的科层激励扭曲与信息向上传递衰减现象",
                "城市空间规划里的公共性萎缩与消费主义景观全面渗透",
                "平台算法调度对零工劳动者时间主权与身体节律的隐蔽规训",
                "县域经济转型过程中的人口外流、财政承压与产业空心化",
                "公共讨论空间极化背后的推荐机制放大与情绪动员经济学",
            ]
            sections = [
                f"主题{idx}聚焦{text}，逐条讨论经验事实{idx}、历史脉络{idx}与结构矛盾{idx}的现实影响。"
                for idx, text in enumerate(phrases, start=1)
            ]
            full_rel = "data/polished/bili_23191782/2024-06-01 - 完整直播 [BV6666666666].md"
            clip_rel = "data/polished/bili_23191782/2024-06-02 - 切片 [BV7777777777].md"
            (archive_root / full_rel).parent.mkdir(parents=True, exist_ok=True)
            (archive_root / full_rel).write_text("# 完整直播\n\n" + "\n\n".join(sections) + "\n", encoding="utf-8")
            (archive_root / clip_rel).write_text("# 切片\n\n" + "\n\n".join(sections[:2]) + "\n", encoding="utf-8")
            write_csv(
                archive_root / "catalog" / "polished_bili_23191782.csv",
                [
                    {
                        "video_id": "BV6666666666", "upload_date": "2024-06-01", "title": "完整直播",
                        "polished_md_rel_path": full_rel, "status": "completed_with_failures",
                    },
                    {
                        "video_id": "BV7777777777", "upload_date": "2024-06-02", "title": "切片",
                        "polished_md_rel_path": clip_rel, "status": "completed",
                    },
                ],
            )
            meta = mod.prepare_polished_corpus(archive_root, out_dir, min_chars=120, min_subset_chars=120)
            self.assertEqual(meta["multi_member_clusters"], 1)
            conn = sqlite3.connect(str(out_dir / "layer0.sqlite"))
            try:
                roles = dict(conn.execute("SELECT video_key, cluster_role FROM video_units").fetchall())
            finally:
                conn.close()
            self.assertEqual(roles["BV6666666666"], "primary")
            self.assertEqual(roles["BV7777777777"], "subset_member")

    def test_assign_splits_cluster_atomic_isolation_and_delta_detection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            archive_root = Path(tmp) / "archive"
            out_dir = Path(tmp) / "out"
            self._build_fixture(archive_root)
            (archive_root / ".weimingzi-restore.json").write_text(
                json.dumps(
                    {
                        "schema_version": 2,
                        "releases": {
                            "polished-base-2017.12.14-2026.11.26": {"sequence": 0},
                            "polished-delta-2021.01.22-2024.09.30": {"sequence": 1},
                        },
                    }
                ),
                encoding="utf-8",
            )

            meta = mod.prepare_polished_corpus(archive_root, out_dir, assign_splits=True)
            self.assertEqual(meta["release_tag"], "polished-delta-2021.01.22-2024.09.30")
            self.assertEqual(
                meta["release_chain"],
                [
                    "polished-base-2017.12.14-2026.11.26",
                    "polished-delta-2021.01.22-2024.09.30",
                ],
            )
            self.assertEqual(meta["split_status"], "assigned")
            self.assertTrue((out_dir / "splits.json").is_file())

            expected_hegel_split, _ = mod.compute_video_split("youtube/ytVid000001")
            conn = sqlite3.connect(str(out_dir / "layer0.sqlite"))
            try:
                rows = {
                    row[0]: {
                        "admission_status": row[1],
                        "cluster_id": row[2],
                        "cluster_role": row[3],
                        "split_status": row[4],
                        "split": row[5],
                        "split_corpus_dir": row[6],
                    }
                    for row in conn.execute(
                        "SELECT video_key, admission_status, cluster_id, cluster_role, split_status, split, split_corpus_dir FROM video_units"
                    )
                }
            finally:
                conn.close()

            # Excluded short video never enters any split
            self.assertEqual(rows["BV3333333333"]["split_status"], "excluded")
            self.assertEqual(rows["BV3333333333"]["split"], "")
            self.assertEqual(rows["BV3333333333"]["split_corpus_dir"], "")

            # Entire multi-member cross-platform cluster shares primary's split atomically
            for key in ("youtube/ytVid000001", "BV4444444444", "BV5555555555"):
                self.assertEqual(rows[key]["split_status"], "assigned")
                self.assertEqual(rows[key]["split"], expected_hegel_split)

            # Secondary members never materialize into split corpus trees
            self.assertTrue(rows["youtube/ytVid000001"]["split_corpus_dir"].startswith(f"splits/{expected_hegel_split}/corpus/"))
            self.assertEqual(rows["BV4444444444"]["split_corpus_dir"], "")
            self.assertEqual(rows["BV5555555555"]["split_corpus_dir"], "")

            # Per-split manifests are pairwise disjoint and sum to all 3 primary units
            seen_keys: set[str] = set()
            for split_name in ("train", "dpo", "test"):
                manifest_path = out_dir / "splits" / f"{split_name}.jsonl"
                self.assertTrue(manifest_path.is_file())
                lines = [json.loads(line) for line in manifest_path.read_text(encoding="utf-8").splitlines() if line.strip()]
                for item in lines:
                    self.assertEqual(item["split"], split_name)
                    self.assertNotIn(item["video_key"], seen_keys)
                    seen_keys.add(item["video_key"])
                    self.assertTrue((out_dir / item["split_corpus_dir"] / "P001.md").is_file())
            self.assertEqual(seen_keys, {"BV1111111111", "BV2222222222", "youtube/ytVid000001"})

            # Chunk suffix normalization matches src/synth/split-hash.ts extractVideoKey
            self.assertEqual(
                mod.compute_hash_bucket("BV1111111111/P001-P004"),
                mod.compute_hash_bucket("BV1111111111"),
            )

            # Rerun without --assign-splits removes stale split artifacts
            meta2 = mod.prepare_polished_corpus(archive_root, out_dir, assign_splits=False)
            self.assertEqual(meta2["split_status"], "unassigned")
            self.assertFalse((out_dir / "splits").exists())
            self.assertFalse((out_dir / "splits.json").exists())

    def test_rejects_path_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            archive_root = Path(tmp) / "archive"
            outside = Path(tmp) / "secret.md"
            outside.write_text("# secret\n\n" + "内容" * 200, encoding="utf-8")
            write_csv(
                archive_root / "catalog" / "polished_bili_23191782.csv",
                [
                    {
                        "video_id": "BV9999999999", "upload_date": "2024-01-01", "title": "escape",
                        "polished_md_rel_path": "../secret.md", "status": "completed",
                    },
                ],
            )
            with self.assertRaises(ValueError):
                mod.prepare_polished_corpus(archive_root, Path(tmp) / "out")


if __name__ == "__main__":
    unittest.main()
