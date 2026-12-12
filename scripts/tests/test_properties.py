import hashlib
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

from hypothesis import given, seed, settings, strategies as st

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import publish_modelscope as base
import publish_modelscope_cpt as cpt
import publish_modelscope_sft as sft
from cpt.mix_replay_corpus import ThirteenGramIndex

RUNS = 250 if os.getenv("EXTENDED_PROPERTIES") else 25
SEED = int(os.getenv("PROPERTY_SEED", "271828"))


class PublicationProperties(unittest.TestCase):
    @seed(SEED)
    @settings(max_examples=RUNS, deadline=None)
    @given(st.text(alphabet="天地玄黄宇宙洪荒日月盈昃辰宿列张", min_size=13, max_size=80))
    def test_heldout_overlap_ignores_punctuation(self, text):
        index = ThirteenGramIndex()
        index.add_text(text)
        self.assertTrue(index.is_contaminated("， ".join(text)))
        self.assertFalse(index.is_contaminated(text[:12]))

    @seed(SEED)
    @settings(max_examples=RUNS, deadline=None)
    @given(st.binary(max_size=4096), st.booleans())
    def test_only_allowlisted_release_files_reach_mock_upload(self, contents, create):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "private.txt").write_bytes(b"private")
            (root / "dataset").write_bytes(contents)
            for publisher in [cpt, sft]:
                self.assertEqual(publisher.sha256_file(root / "dataset"), hashlib.sha256(contents).hexdigest())
                self.assertEqual(publisher.format_size(2**30), "1.00 GB")
            self.assertEqual(base.format_size(2**30), "1024.00 MB")
            api = Mock()
            args = SimpleNamespace(create=create, visibility="private", license="other", chinese_name="x",
                                   description="x", commit_message="test", revision="test")

            def upload(**kwargs):
                snapshot = Path(kwargs["folder_path"])
                self.assertEqual([p.name for p in snapshot.iterdir()], ["dataset"])
                self.assertEqual((snapshot / "dataset").read_bytes(), contents)
            api.upload_folder.side_effect = upload
            base.upload_snapshot(api, FileExistsError, args, root, "test/data", ["dataset"])
            self.assertEqual(api.create_repo.call_count, int(create))
            api.upload_folder.assert_called_once()
            self.assertFalse(Path(api.upload_folder.call_args.kwargs["folder_path"]).exists())
