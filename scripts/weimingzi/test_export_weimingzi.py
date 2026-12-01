"""Regression tests for transcript selection and export."""
import tempfile
import unittest
from pathlib import Path

from export_weimingzi import choose_primary, clean_text, put, record_route, title_prefix


class TranscriptExportTests(unittest.TestCase):
    def test_clean_text_preserves_words_formulas_and_paragraphs(self):
        source = "\ufeff  甲\u200b文  \r\n \t\r\n\r\na<0 与 a>1。\t\r\n"
        cleaned, _ = clean_text(source)
        self.assertEqual(cleaned, "甲文\n\na<0 与 a>1。\n")

    def test_complete_beats_partial_even_if_partial_is_revision(self):
        complete = {"id": "b", "is_complete": True, "inputs": []}
        partial = {"id": "a", "is_complete": False, "inputs": [{"role": "derived_from", "target_id": "b"}]}
        selected, _ = choose_primary([partial, complete])
        self.assertEqual(selected["id"], "b")

    def test_native_part_number_and_title_reach_the_export(self):
        parent = {"id": "i-" + "1" * 24, "kind": "video", "title": "哲学讲座",
                  "identifiers": {"bilibili_bvid": ["BV1Qv4113798"]}}
        item = {"id": "i-" + "2" * 24, "kind": "video_part", "parent_id": parent["id"], "title": "导论",
                "part_number": 7, "identifiers": {"bilibili_bvid": ["BV1Qv4113798"],
                                                  "bilibili_part": ["BV1Qv4113798:P7"]}}
        route = record_route(item, {parent["id"]: parent})
        self.assertEqual(route["primary_path"], "by_bv/BV1Qv4113798/P007.md")
        self.assertEqual(title_prefix(item, parent, route["part"]), "# 哲学讲座\n\n## P007：导论\n\n")

    def test_existing_different_bytes_are_preserved(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "a.md"
            put(path, b"original", False)
            with self.assertRaises(ValueError):
                put(path, b"different", False)
            self.assertEqual(path.read_bytes(), b"original")


if __name__ == "__main__":
    unittest.main()
