"""Layer 0 corpus ingestion, normalization, deduplication, clustering, and optional leak-proof 3-way split
for weimingzi_archive polished releases.

Python 3.12+, standard library only. The source archive directory is strictly read-only.
When --assign-splits is enabled, every admitted cluster is atomically assigned to train / dpo / test
by hashing its primary representative's video_key with the exact SHA-256 bucket formula used in
src/synth/split-hash.ts, preventing cross-platform or clip-vs-full leakage across splits.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import re
import shutil
import sqlite3
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable


LAYER0_SCHEMA_VERSION = 2
DEFAULT_SPLIT_SALT = "weimingzi-split-v1"
DEFAULT_TEST_RATIO = 0.10
DEFAULT_DPO_RATIO = 0.10
VALID_SPLITS = ("train", "dpo", "test")
CHUNK_SUFFIX_RE = re.compile(r"/P\d+(?:-P\d+)?$", re.IGNORECASE)
BVID_RE = re.compile(r"^(BV[0-9A-Za-z]{10})(?:_[pP](\d+))?$")
PART_SUFFIX_RE = re.compile(r"^(.+?)(?:_[pP](\d+))$")
HEADING_LINE_RE = re.compile(r"^\s*#{1,6}\s+.*$")
NON_ALNUM_CJK_RE = re.compile(r"[^0-9A-Za-z\u4e00-\u9fff]+")
# Shift-invariant anchor regex over frequent Chinese characters & ASCII vowels.
# Used only for fast candidate recall; every candidate pair is verified with exact k-grams.
ANCHOR_CHARS = "的了一是不在人有我他这个们中来上大为和国地到以说时要就出会可etao"


def _anchor_regex(k: int) -> re.Pattern[str]:
    return re.compile(rf"(?=([{ANCHOR_CHARS}][0-9A-Za-z\u4e00-\u9fff]{{{k - 1}}}))")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_text(text: str) -> str:
    return sha256_bytes(text.encode("utf-8"))


def clean_markdown(text: str) -> str:
    """Losslessly normalize line endings, BOM, zero-width spaces, and trailing spaces."""
    if not isinstance(text, str) or not text.strip():
        raise ValueError("Markdown content must be non-empty")
    normalized = text.lstrip("\ufeff").replace("\u200b", "").replace("\ufeff", "")
    normalized = normalized.replace("\r\n", "\n").replace("\r", "\n")
    normalized = "\n".join(line.rstrip(" \t") for line in normalized.split("\n"))
    normalized = re.sub(r"\n{3,}", "\n\n", normalized).strip() + "\n"
    return normalized


def strip_leading_headings(markdown: str) -> str:
    """Remove leading Markdown title headings before body fingerprinting."""
    lines = markdown.split("\n")
    idx = 0
    while idx < len(lines) and (not lines[idx].strip() or HEADING_LINE_RE.match(lines[idx])):
        idx += 1
    body = "\n".join(lines[idx:]).strip()
    return body if body else markdown.strip()


def normalize_for_fingerprint(markdown: str) -> str:
    """Strip headings, whitespace, and punctuation for robust duplicate matching."""
    body = strip_leading_headings(markdown).lower()
    return NON_ALNUM_CJK_RE.sub("", body)


def merge_markdown_parts(parts: list[str]) -> str:
    """Merge ordered multi-P markdown parts, mirroring src/synth/corpus.ts mergeVideoParts."""
    cleaned = [clean_markdown(p).strip() for p in parts if p and p.strip()]
    if not cleaned:
        raise ValueError("Cannot merge empty parts")
    if len(cleaned) == 1:
        return cleaned[0] + "\n"

    first_lines = cleaned[0].split("\n")
    shared_heading = first_lines[0].strip() if first_lines and first_lines[0].startswith("# ") else None
    merged = [cleaned[0]]
    for text in cleaned[1:]:
        if shared_heading:
            lines = text.split("\n")
            if lines and lines[0].strip() == shared_heading:
                start = 1
                while start < len(lines) and not lines[start].strip():
                    start += 1
                text = "\n".join(lines[start:]).strip()
        if text:
            merged.append(text)
    return "\n\n".join(merged) + "\n"


def parse_video_identity(source_group: str, raw_video_id: str) -> tuple[str, str, int]:
    """Normalize (source_group, raw_video_id) -> (platform, video_key, part_no).

    Aligned with src/synth/split-hash.ts & src/synth/corpus.ts conventions:
    - Bilibili: BVxxxx (multi-P BVxxxx_p2 -> video_key='BVxxxx', part_no=2)
    - YouTube: youtube/<id>
    """
    raw = raw_video_id.strip()
    if not raw:
        raise ValueError(f"Empty video_id in group {source_group}")
    if source_group.startswith("bili"):
        match = BVID_RE.match(raw)
        if match:
            bvid = match.group(1)
            part_no = int(match.group(2)) if match.group(2) else 1
            return "bilibili", bvid, part_no
        part_match = PART_SUFFIX_RE.match(raw)
        if part_match:
            return "bilibili", part_match.group(1), int(part_match.group(2))
        return "bilibili", raw, 1
    if source_group.startswith("yt"):
        part_match = PART_SUFFIX_RE.match(raw)
        if part_match:
            return "youtube", f"youtube/{part_match.group(1)}", int(part_match.group(2))
        return "youtube", f"youtube/{raw}", 1
    part_match = PART_SUFFIX_RE.match(raw)
    if part_match:
        return source_group, f"{source_group}/{part_match.group(1)}", int(part_match.group(2))
    return source_group, f"{source_group}/{raw}", 1


def length_bucket(chars: int, min_chars: int) -> str:
    if chars < min_chars:
        return "tiny"
    if chars < 3_000:
        return "short"
    if chars < 10_000:
        return "medium"
    if chars < 25_000:
        return "long"
    return "xlong"


def safe_resolve_under(root: Path, rel_path: str) -> Path:
    root_resolved = root.resolve()
    target = (root_resolved / rel_path).resolve()
    try:
        target.relative_to(root_resolved)
    except ValueError as exc:
        raise ValueError(f"Path escapes archive root: {rel_path}") from exc
    return target


def parse_int(value: str | None, default: int = 0) -> int:
    if value is None or not str(value).strip():
        return default
    return int(float(str(value).strip()))


def parse_float(value: str | None, default: float = 0.0) -> float:
    if value is None or not str(value).strip():
        return default
    return float(str(value).strip())


@dataclass
class RawRecord:
    source_group: str
    platform: str
    raw_video_id: str
    video_key: str
    part_no: int
    upload_date: str
    title: str
    duration_sec: float
    source_url: str
    polished_md_rel_path: str
    status: str
    model_id: str
    input_chars: int
    output_chars: int
    audit_findings: int
    revision_applied: int
    updated_at: str
    file_sha256: str = ""
    body_sha256: str = ""
    clean_chars: int = 0
    clean_text: str = ""
    fingerprint_text: str = ""
    dedup_status: str = "kept"
    dedup_reason: str = ""


@dataclass
class VideoUnit:
    video_key: str
    source_group: str
    platform: str
    title: str
    earliest_upload_date: str
    latest_upload_date: str
    part_count: int
    raw_record_count: int
    total_duration_sec: float
    status_summary: str
    quality_tier: str  # "clean" | "warning"
    clean_chars: int
    fingerprint_chars: int
    body_sha256: str
    length_bucket: str
    admission_status: str  # "admitted" | "excluded_short"
    exclusion_reason: str
    parts: list[RawRecord] = field(default_factory=list)
    merged_clean_text: str = ""
    fingerprint_text: str = ""
    cluster_id: str = ""
    cluster_role: str = "primary"  # "primary" | "duplicate_member" | "subset_member" | "excluded"
    split_status: str = "unassigned"  # "unassigned" | "assigned" | "excluded"
    split: str = ""  # "" | "train" | "dpo" | "test"
    split_bucket: float | None = None
    canonical_corpus_dir: str = ""
    split_corpus_dir: str = ""


@dataclass
class NearDupEdge:
    video_key_a: str
    video_key_b: str
    relation: str  # "exact_duplicate" | "near_duplicate" | "subset_clip"
    jaccard: float
    containment: float
    cross_platform: bool
    chars_a: int
    chars_b: int
    title_a: str
    title_b: str


def extract_anchor_shingles(fp_text: str, k: int = 5) -> set[str]:
    """Extract shift-invariant anchor shingles, with strided fallback for short/non-CJK text."""
    if len(fp_text) < k:
        return {fp_text} if fp_text else set()
    pattern = _anchor_regex(k)
    anchors = {m.group(1) for m in pattern.finditer(fp_text)}
    if len(anchors) >= 24 or len(fp_text) < 256:
        return anchors if anchors else {fp_text[i : i + k] for i in range(0, len(fp_text) - k + 1, 2)}
    # Fallback for English/math-heavy texts with sparse Chinese anchors
    stride = max(1, (len(fp_text) - k) // 400)
    return {fp_text[i : i + k] for i in range(0, len(fp_text) - k + 1, stride)}


def exact_shingle_similarity(text_a: str, text_b: str, k: int = 5) -> tuple[float, float]:
    """Compute exact step-1 k-gram Jaccard and Containment between two fingerprinted texts."""
    if not text_a or not text_b:
        return 0.0, 0.0
    if text_a == text_b:
        return 1.0, 1.0
    if len(text_a) < k or len(text_b) < k:
        return (1.0, 1.0) if text_a == text_b else (0.0, 0.0)
    set_a = {text_a[i : i + k] for i in range(len(text_a) - k + 1)}
    set_b = {text_b[i : i + k] for i in range(len(text_b) - k + 1)}
    if not set_a or not set_b:
        return 0.0, 0.0
    inter = len(set_a & set_b)
    if inter == 0:
        return 0.0, 0.0
    union = len(set_a) + len(set_b) - inter
    min_size = min(len(set_a), len(set_b))
    return inter / union, inter / min_size


class UnionFind:
    def __init__(self, items: Iterable[str]) -> None:
        self.parent = {item: item for item in items}

    def find(self, x: str) -> str:
        root = x
        while self.parent[root] != root:
            root = self.parent[root]
        while self.parent[x] != root:
            nxt = self.parent[x]
            self.parent[x] = root
            x = nxt
        return root

    def union(self, a: str, b: str) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            if ra < rb:
                self.parent[rb] = ra
            else:
                self.parent[ra] = rb


def detect_near_duplicates(
    units: list[VideoUnit],
    *,
    jaccard_threshold: float = 0.30,
    containment_threshold: float = 0.50,
    min_subset_chars: int = 400,
    shingle_size: int = 5,
) -> list[NearDupEdge]:
    """Two-stage exact + near-duplicate + subset-clip detection across admitted video units."""
    admitted = [u for u in units if u.admission_status == "admitted"]
    if len(admitted) < 2:
        return []

    edges: dict[tuple[str, str], NearDupEdge] = {}

    def record_edge(a: VideoUnit, b: VideoUnit, relation: str, jacc: float, cont: float) -> None:
        if a.video_key > b.video_key:
            a, b = b, a
        pair = (a.video_key, b.video_key)
        existing = edges.get(pair)
        if existing and existing.relation == "exact_duplicate":
            return
        edges[pair] = NearDupEdge(
            video_key_a=a.video_key,
            video_key_b=b.video_key,
            relation=relation,
            jaccard=round(jacc, 4),
            containment=round(cont, 4),
            cross_platform=(a.platform != b.platform),
            chars_a=a.clean_chars,
            chars_b=b.clean_chars,
            title_a=a.title,
            title_b=b.title,
        )

    # Stage 0: exact body_sha256 matches
    by_hash: dict[str, list[VideoUnit]] = defaultdict(list)
    for unit in admitted:
        by_hash[unit.body_sha256].append(unit)
    for group in by_hash.values():
        if len(group) > 1:
            group_sorted = sorted(group, key=lambda u: u.video_key)
            anchor = group_sorted[0]
            for other in group_sorted[1:]:
                record_edge(anchor, other, "exact_duplicate", 1.0, 1.0)

    # Stage 1: anchor-shingle inverted index for fast candidate recall
    anchor_sets: list[set[str]] = [extract_anchor_shingles(u.fingerprint_text, k=shingle_size) for u in admitted]
    posting: dict[str, list[int]] = defaultdict(list)
    for idx, shingles in enumerate(anchor_sets):
        for sh in shingles:
            posting[sh].append(idx)

    # Ignore ultra-common boilerplate shingles appearing in >3% of corpus (min 20 docs)
    max_df = max(20, min(50, int(len(admitted) * 0.03)))
    pair_shared: Counter[tuple[int, int]] = Counter()
    for doc_list in posting.values():
        n = len(doc_list)
        if n < 2 or n > max_df:
            continue
        for i in range(n):
            di = doc_list[i]
            for j in range(i + 1, n):
                pair_shared[(di, doc_list[j])] += 1

    # Stage 2: exact step-1 k-gram verification on candidate pairs
    pre_jacc = max(0.12, jaccard_threshold * 0.45)
    pre_cont = max(0.25, containment_threshold * 0.55)

    for (i, j), shared in pair_shared.items():
        if shared < 3:
            continue
        size_i, size_j = len(anchor_sets[i]), len(anchor_sets[j])
        min_s = min(size_i, size_j)
        if min_s == 0:
            continue
        approx_cont = shared / min_s
        approx_jacc = shared / (size_i + size_j - shared)
        if approx_jacc < pre_jacc and approx_cont < pre_cont:
            continue

        ua, ub = admitted[i], admitted[j]
        pair_key = (min(ua.video_key, ub.video_key), max(ua.video_key, ub.video_key))
        if pair_key in edges:
            continue

        jacc, cont = exact_shingle_similarity(ua.fingerprint_text, ub.fingerprint_text, k=shingle_size)
        min_chars = min(ua.clean_chars, ub.clean_chars)
        if jacc >= jaccard_threshold:
            record_edge(ua, ub, "near_duplicate", jacc, cont)
        elif cont >= containment_threshold and min_chars >= min_subset_chars:
            record_edge(ua, ub, "subset_clip", jacc, cont)

    return sorted(edges.values(), key=lambda e: (-int(e.cross_platform), -e.jaccard, -e.containment, e.video_key_a, e.video_key_b))


def choose_cluster_primary(members: list[VideoUnit]) -> VideoUnit:
    """Deterministically pick the canonical primary representative of a duplicate cluster.

    Order:
    1. Completeness: substantially fuller version beats shorter clip (within 85% of max_clean_chars)
    2. Quality tier: 'clean' beats 'warning' among full-length equivalents
    3. Platform tie-breaker: 'bilibili' beats 'youtube'
    4. Exact length (longer), then lexicographically smallest video_key
    """
    max_clean_chars = max(m.clean_chars for m in members)

    def sort_key(unit: VideoUnit) -> tuple:
        near_max_len = 0 if unit.clean_chars >= max_clean_chars * 0.85 else 1
        tier_rank = 0 if unit.quality_tier == "clean" else 1
        platform_rank = 0 if unit.platform == "bilibili" else 1
        return (near_max_len, tier_rank, platform_rank, -unit.clean_chars, unit.video_key)

    return min(members, key=sort_key)


def build_clusters(units: list[VideoUnit], edges: list[NearDupEdge]) -> list[dict]:
    """Assign stable cluster_id and cluster_role to all units."""
    admitted = [u for u in units if u.admission_status == "admitted"]
    excluded = [u for u in units if u.admission_status != "admitted"]
    for u in excluded:
        u.cluster_id = f"excluded:{u.video_key}"
        u.cluster_role = "excluded"

    uf = UnionFind(u.video_key for u in admitted)
    edges_by_unit: dict[str, list[NearDupEdge]] = defaultdict(list)
    for edge in edges:
        uf.union(edge.video_key_a, edge.video_key_b)
        edges_by_unit[edge.video_key_a].append(edge)
        edges_by_unit[edge.video_key_b].append(edge)

    groups: dict[str, list[VideoUnit]] = defaultdict(list)
    for u in admitted:
        groups[uf.find(u.video_key)].append(u)

    cluster_summaries: list[dict] = []
    for members in groups.values():
        primary = choose_cluster_primary(members)
        cluster_id = f"cluster:{primary.video_key}"
        member_keys = {m.video_key for m in members}
        cluster_edges = [
            e for e in edges if e.video_key_a in member_keys and e.video_key_b in member_keys
        ]
        for m in members:
            m.cluster_id = cluster_id
            if m.video_key == primary.video_key:
                m.cluster_role = "primary"
            else:
                incident = [e for e in cluster_edges if e.video_key_a == m.video_key or e.video_key_b == m.video_key]
                has_dup = any(e.relation in ("exact_duplicate", "near_duplicate") for e in incident)
                m.cluster_role = "duplicate_member" if has_dup else "subset_member"

        platforms = sorted({m.platform for m in members})
        relations = sorted({e.relation for e in cluster_edges})
        cluster_summaries.append({
            "cluster_id": cluster_id,
            "primary_video_key": primary.video_key,
            "member_count": len(members),
            "platforms": platforms,
            "has_cross_platform": len(platforms) > 1,
            "relations": relations,
            "total_clean_chars": sum(m.clean_chars for m in members),
            "primary_clean_chars": primary.clean_chars,
            "members": [
                {
                    "video_key": m.video_key,
                    "platform": m.platform,
                    "source_group": m.source_group,
                    "cluster_role": m.cluster_role,
                    "quality_tier": m.quality_tier,
                    "upload_date": m.earliest_upload_date,
                    "clean_chars": m.clean_chars,
                    "part_count": m.part_count,
                    "title": m.title,
                }
                for m in sorted(members, key=lambda x: (0 if x.video_key == primary.video_key else 1, -x.clean_chars, x.video_key))
            ],
            "edges": [
                {
                    "video_key_a": e.video_key_a,
                    "video_key_b": e.video_key_b,
                    "relation": e.relation,
                    "jaccard": e.jaccard,
                    "containment": e.containment,
                    "cross_platform": e.cross_platform,
                }
                for e in cluster_edges
            ],
        })

    cluster_summaries.sort(key=lambda c: (-int(c["has_cross_platform"]), -c["member_count"], c["cluster_id"]))
    return cluster_summaries


def compute_hash_bucket(video_id_or_key: str, salt: str = DEFAULT_SPLIT_SALT) -> float:
    """Deterministic SHA-256 hash bucket in [0, 1), byte-for-byte identical to src/synth/split-hash.ts."""
    clean_input = video_id_or_key.strip()
    if not clean_input:
        raise ValueError("video_key must be non-empty")
    video_key = CHUNK_SUFFIX_RE.sub("", clean_input)
    clean_salt = salt.strip()
    if not clean_salt:
        raise ValueError("salt must be non-empty")
    hex_prefix = sha256_text(f"{clean_salt}:{video_key}")[:8]
    return int(hex_prefix, 16) / 0x1_0000_0000


def compute_video_split(
    video_id_or_key: str,
    *,
    salt: str = DEFAULT_SPLIT_SALT,
    test_ratio: float = DEFAULT_TEST_RATIO,
    dpo_ratio: float = DEFAULT_DPO_RATIO,
) -> tuple[str, float]:
    """Deterministically assign 'test' | 'dpo' | 'train' identically to src/synth/split-hash.ts."""
    if not math.isfinite(test_ratio) or test_ratio < 0.0 or test_ratio >= 1.0:
        raise ValueError("test_ratio must be a finite number in [0, 1)")
    if not math.isfinite(dpo_ratio) or dpo_ratio < 0.0 or dpo_ratio >= 1.0:
        raise ValueError("dpo_ratio must be a finite number in [0, 1)")
    if test_ratio + dpo_ratio >= 1.0:
        raise ValueError("test_ratio + dpo_ratio must be < 1")
    bucket = compute_hash_bucket(video_id_or_key, salt)
    if bucket < test_ratio:
        return "test", bucket
    if bucket < test_ratio + dpo_ratio:
        return "dpo", bucket
    return "train", bucket


def assign_cluster_splits(
    units: list[VideoUnit],
    clusters: list[dict],
    *,
    salt: str = DEFAULT_SPLIT_SALT,
    test_ratio: float = DEFAULT_TEST_RATIO,
    dpo_ratio: float = DEFAULT_DPO_RATIO,
) -> list[dict]:
    """Atomically assign train/dpo/test to every cluster by hashing its primary_video_key.

    Returns a list of prevented cross-split leak records (secondary members whose standalone
    video_key hash would have fallen into a different split from their cluster primary).
    """
    unit_by_key = {u.video_key: u for u in units}
    prevented_leaks: list[dict] = []

    for unit in units:
        if unit.admission_status != "admitted":
            unit.split_status = "excluded"
            unit.split = ""
            unit.split_bucket = None

    for cluster in clusters:
        primary_key = cluster["primary_video_key"]
        split_name, bucket = compute_video_split(
            primary_key,
            salt=salt,
            test_ratio=test_ratio,
            dpo_ratio=dpo_ratio,
        )
        cluster["split"] = split_name
        cluster["split_bucket"] = round(bucket, 8)
        for member in cluster["members"]:
            m_key = member["video_key"]
            unit = unit_by_key[m_key]
            unit.split_status = "assigned"
            unit.split = split_name
            unit.split_bucket = bucket
            member["split"] = split_name
            if m_key != primary_key:
                raw_split, raw_bucket = compute_video_split(
                    m_key,
                    salt=salt,
                    test_ratio=test_ratio,
                    dpo_ratio=dpo_ratio,
                )
                member["raw_standalone_split"] = raw_split
                if raw_split != split_name:
                    prevented_leaks.append({
                        "cluster_id": cluster["cluster_id"],
                        "primary_video_key": primary_key,
                        "primary_split": split_name,
                        "member_video_key": m_key,
                        "member_role": unit.cluster_role,
                        "member_platform": unit.platform,
                        "member_raw_split": raw_split,
                        "member_raw_bucket": round(raw_bucket, 8),
                        "member_clean_chars": unit.clean_chars,
                        "member_title": unit.title,
                    })

    # Hard leak-isolation assertions before any artifact is written
    seen_primary_by_split: dict[str, set[str]] = {s: set() for s in VALID_SPLITS}
    for cluster in clusters:
        member_splits = {unit_by_key[m["video_key"]].split for m in cluster["members"]}
        if len(member_splits) != 1 or next(iter(member_splits)) not in VALID_SPLITS:
            raise AssertionError(f"Cluster split isolation violated for {cluster['cluster_id']}: {member_splits}")
    for unit in units:
        if unit.admission_status == "admitted":
            if unit.split not in VALID_SPLITS or unit.split_status != "assigned":
                raise AssertionError(f"Admitted unit missing valid split: {unit.video_key}")
            if unit.cluster_role == "primary":
                seen_primary_by_split[unit.split].add(unit.video_key)
        else:
            if unit.split != "" or unit.split_status != "excluded":
                raise AssertionError(f"Excluded unit should not receive a split: {unit.video_key}")
    for i, sa in enumerate(VALID_SPLITS):
        for sb in VALID_SPLITS[i + 1 :]:
            overlap = seen_primary_by_split[sa] & seen_primary_by_split[sb]
            if overlap:
                raise AssertionError(f"Split overlap between {sa} and {sb}: {sorted(overlap)[:5]}")

    return prevented_leaks


def discover_catalog_csvs(archive_root: Path) -> list[tuple[str, Path]]:
    catalog_dir = archive_root / "catalog"
    if not catalog_dir.is_dir():
        raise FileNotFoundError(f"Catalog directory not found: {catalog_dir}")
    csvs: list[tuple[str, Path]] = []
    for path in sorted(catalog_dir.glob("polished_*.csv")):
        group = path.stem[len("polished_") :]
        if group:
            csvs.append((group, path))
    if not csvs:
        raise FileNotFoundError(f"No polished_*.csv found under {catalog_dir}")
    return csvs


def detect_release_info(archive_root: Path) -> tuple[str, list[str]]:
    """Detect the latest applied polished release tag and ordered base+delta chain."""
    for restore_meta in (
        archive_root / ".weimingzi-restore.json",
        archive_root / "data" / ".weimingzi-restore.json",
    ):
        if not restore_meta.is_file():
            continue
        try:
            payload = json.loads(restore_meta.read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(payload, dict):
            releases = payload.get("releases")
            if isinstance(releases, dict):
                polished_entries = []
                for tag, info in releases.items():
                    if isinstance(tag, str) and tag.startswith("polished-"):
                        seq = info.get("sequence", 0) if isinstance(info, dict) else 0
                        if not isinstance(seq, int):
                            seq = 0
                        polished_entries.append((seq, tag))
                if polished_entries:
                    polished_entries.sort(key=lambda item: (item[0], item[1]))
                    chain = [tag for _, tag in polished_entries]
                    return chain[-1], chain
            for key in ("polished", "last_tag", "tag"):
                val = payload.get(key)
                if isinstance(val, str) and val.strip():
                    tag = val.strip()
                    return tag, [tag]
                if isinstance(val, dict):
                    for sub in ("tag", "latest_tag", "base_tag"):
                        if isinstance(val.get(sub), str) and val[sub].strip():
                            tag = val[sub].strip()
                            return tag, [tag]

    releases_catalog = archive_root / "catalog" / "releases.json"
    if releases_catalog.is_file():
        try:
            payload = json.loads(releases_catalog.read_text(encoding="utf-8"))
            polished = payload.get("streams", {}).get("polished", {})
            if isinstance(polished, dict):
                chain: list[str] = []
                base = polished.get("base")
                if isinstance(base, dict) and isinstance(base.get("tag"), str) and base["tag"].strip():
                    chain.append(base["tag"].strip())
                deltas = polished.get("deltas")
                if isinstance(deltas, list):
                    ordered_deltas = sorted(
                        (d for d in deltas if isinstance(d, dict) and isinstance(d.get("tag"), str)),
                        key=lambda d: (d.get("sequence", 0), d["tag"]),
                    )
                    for d in ordered_deltas:
                        tag = d["tag"].strip()
                        if tag:
                            chain.append(tag)
                if chain:
                    return chain[-1], chain
        except Exception:
            pass

    manifests_dir = archive_root / "manifests"
    if manifests_dir.is_dir():
        tags = sorted(p.name for p in manifests_dir.iterdir() if p.is_dir() and p.name.startswith("polished-"))
        if tags:
            return tags[-1], tags
    return "unknown", []


def detect_release_tag(archive_root: Path) -> str:
    tag, _ = detect_release_info(archive_root)
    return tag


def load_raw_records(archive_root: Path) -> list[RawRecord]:
    records: list[RawRecord] = []
    for source_group, csv_path in discover_catalog_csvs(archive_root):
        with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            for row in reader:
                raw_vid = (row.get("video_id") or "").strip()
                rel_path = (row.get("polished_md_rel_path") or "").strip()
                if not raw_vid or not rel_path:
                    raise ValueError(f"Missing video_id or polished_md_rel_path in {csv_path}")
                platform, video_key, part_no = parse_video_identity(source_group, raw_vid)
                md_path = safe_resolve_under(archive_root, rel_path)
                if not md_path.is_file():
                    raise FileNotFoundError(
                        f"Missing polished markdown file: {md_path} "
                        f"(run restore.py in {archive_root} first)"
                    )
                raw_bytes = md_path.read_bytes()
                cleaned = clean_markdown(raw_bytes.decode("utf-8"))
                fp_text = normalize_for_fingerprint(cleaned)
                records.append(RawRecord(
                    source_group=source_group,
                    platform=platform,
                    raw_video_id=raw_vid,
                    video_key=video_key,
                    part_no=part_no,
                    upload_date=(row.get("upload_date") or "").strip(),
                    title=(row.get("title") or "").strip(),
                    duration_sec=parse_float(row.get("duration_sec")),
                    source_url=(row.get("source_url") or "").strip(),
                    polished_md_rel_path=rel_path.replace("\\", "/"),
                    status=(row.get("status") or "").strip() or "unknown",
                    model_id=(row.get("model_id") or "").strip(),
                    input_chars=parse_int(row.get("input_chars")),
                    output_chars=parse_int(row.get("output_chars")),
                    audit_findings=parse_int(row.get("audit_findings")),
                    revision_applied=parse_int(row.get("revision_applied")),
                    updated_at=(row.get("updated_at") or "").strip(),
                    file_sha256=sha256_bytes(raw_bytes),
                    body_sha256=sha256_text(fp_text),
                    clean_chars=len(cleaned.strip()),
                    clean_text=cleaned,
                    fingerprint_text=fp_text,
                ))
    return records


def build_video_units(records: list[RawRecord], *, min_chars: int) -> list[VideoUnit]:
    grouped: dict[str, list[RawRecord]] = defaultdict(list)
    for rec in records:
        grouped[rec.video_key].append(rec)

    units: list[VideoUnit] = []
    for video_key in sorted(grouped):
        recs = sorted(grouped[video_key], key=lambda r: (r.part_no, r.raw_video_id, r.polished_md_rel_path))
        seen_paths: set[str] = set()
        seen_bodies: set[str] = set()
        kept_parts: list[RawRecord] = []

        for rec in recs:
            norm_path = rec.polished_md_rel_path.lower()
            if norm_path in seen_paths:
                rec.dedup_status = "dropped_duplicate_path"
                rec.dedup_reason = f"Shares identical source path with an earlier part in {video_key}"
                continue
            if rec.body_sha256 in seen_bodies:
                rec.dedup_status = "dropped_duplicate_part_content"
                rec.dedup_reason = f"Identical normalized body hash to an earlier part in {video_key}"
                continue
            seen_paths.add(norm_path)
            seen_bodies.add(rec.body_sha256)
            rec.dedup_status = "kept"
            kept_parts.append(rec)

        merged_clean = merge_markdown_parts([p.clean_text for p in kept_parts])
        merged_fp = normalize_for_fingerprint(merged_clean)
        clean_len = len(merged_clean.strip())
        dates = sorted(p.upload_date for p in kept_parts if p.upload_date)
        statuses = Counter(p.status for p in kept_parts)
        all_completed = all(p.status == "completed" for p in kept_parts)
        quality_tier = "clean" if all_completed else "warning"
        status_summary = ", ".join(f"{k}:{v}" for k, v in sorted(statuses.items()))
        admitted = clean_len >= min_chars

        units.append(VideoUnit(
            video_key=video_key,
            source_group=kept_parts[0].source_group,
            platform=kept_parts[0].platform,
            title=kept_parts[0].title,
            earliest_upload_date=dates[0] if dates else "",
            latest_upload_date=dates[-1] if dates else "",
            part_count=len(kept_parts),
            raw_record_count=len(recs),
            total_duration_sec=round(sum(p.duration_sec for p in kept_parts), 2),
            status_summary=status_summary,
            quality_tier=quality_tier,
            clean_chars=clean_len,
            fingerprint_chars=len(merged_fp),
            body_sha256=sha256_text(merged_fp),
            length_bucket=length_bucket(clean_len, min_chars),
            admission_status="admitted" if admitted else "excluded_short",
            exclusion_reason="" if admitted else f"clean_chars ({clean_len}) < min_chars ({min_chars})",
            parts=kept_parts,
            merged_clean_text=merged_clean,
            fingerprint_text=merged_fp,
        ))
    return units


def _unit_relative_corpus_subpath(unit: VideoUnit) -> Path:
    if unit.platform == "bilibili":
        return Path("by_bv") / unit.video_key
    if unit.platform == "youtube":
        yt_id = unit.video_key.split("/", 1)[1] if "/" in unit.video_key else unit.video_key
        return Path("youtube") / yt_id
    safe_key = unit.video_key.replace("/", "_")
    return Path(unit.source_group) / safe_key


def materialize_corpus_tree(out_dir: Path, units: list[VideoUnit]) -> int:
    """Write admitted primary units into a synth-compatible corpus tree (by_bv/ & youtube/)."""
    corpus_dir = out_dir / "corpus"
    if corpus_dir.exists():
        shutil.rmtree(corpus_dir)
    corpus_dir.mkdir(parents=True, exist_ok=True)

    written_files = 0
    for unit in units:
        if unit.admission_status != "admitted" or unit.cluster_role != "primary":
            unit.canonical_corpus_dir = ""
            continue
        rel_dir = Path("corpus") / _unit_relative_corpus_subpath(unit)
        target_dir = out_dir / rel_dir
        target_dir.mkdir(parents=True, exist_ok=True)
        unit.canonical_corpus_dir = rel_dir.as_posix()

        for seq_idx, part in enumerate(unit.parts, start=1):
            part_file = target_dir / f"P{seq_idx:03d}.md"
            part_file.write_text(part.clean_text, encoding="utf-8", newline="\n")
            written_files += 1
    return written_files


def materialize_split_outputs(
    out_dir: Path,
    *,
    meta: dict,
    units: list[VideoUnit],
    clusters: list[dict],
    prevented_leaks: list[dict],
    write_corpus: bool,
) -> dict:
    """Write strictly disjoint per-split corpus trees, JSONL manifests, and splits.json lockfile."""
    splits_root = out_dir / "splits"
    if splits_root.exists():
        shutil.rmtree(splits_root)
    splits_root.mkdir(parents=True, exist_ok=True)

    for unit in units:
        unit.split_corpus_dir = ""

    split_summary: dict[str, dict] = {}
    written_by_split: dict[str, int] = {s: 0 for s in VALID_SPLITS}

    for split_name in VALID_SPLITS:
        split_admitted = [u for u in units if u.admission_status == "admitted" and u.split == split_name]
        split_primary = [u for u in split_admitted if u.cluster_role == "primary"]
        split_secondary = [u for u in split_admitted if u.cluster_role != "primary"]
        split_clusters = [c for c in clusters if c.get("split") == split_name]

        if write_corpus:
            split_corpus_root = splits_root / split_name / "corpus"
            split_corpus_root.mkdir(parents=True, exist_ok=True)
            for unit in split_primary:
                rel_dir = Path("splits") / split_name / "corpus" / _unit_relative_corpus_subpath(unit)
                target_dir = out_dir / rel_dir
                target_dir.mkdir(parents=True, exist_ok=True)
                unit.split_corpus_dir = rel_dir.as_posix()
                for seq_idx, part in enumerate(unit.parts, start=1):
                    part_file = target_dir / f"P{seq_idx:03d}.md"
                    part_file.write_text(part.clean_text, encoding="utf-8", newline="\n")
                    written_by_split[split_name] += 1

        manifest_lines: list[str] = []
        for unit in sorted(split_primary, key=lambda u: u.video_key):
            manifest_lines.append(json.dumps({
                "split": split_name,
                "split_bucket": round(unit.split_bucket, 8) if unit.split_bucket is not None else None,
                "cluster_id": unit.cluster_id,
                "video_key": unit.video_key,
                "source_group": unit.source_group,
                "platform": unit.platform,
                "title": unit.title,
                "earliest_upload_date": unit.earliest_upload_date,
                "latest_upload_date": unit.latest_upload_date,
                "part_count": unit.part_count,
                "quality_tier": unit.quality_tier,
                "clean_chars": unit.clean_chars,
                "body_sha256": unit.body_sha256,
                "length_bucket": unit.length_bucket,
                "canonical_corpus_dir": unit.canonical_corpus_dir,
                "split_corpus_dir": unit.split_corpus_dir,
            }, ensure_ascii=False))
        manifest_text = ("\n".join(manifest_lines) + "\n") if manifest_lines else ""
        manifest_path = splits_root / f"{split_name}.jsonl"
        manifest_path.write_text(manifest_text, encoding="utf-8", newline="\n")

        primary_chars = sum(u.clean_chars for u in split_primary)
        clean_units = [u for u in split_primary if u.quality_tier == "clean"]
        warning_units = [u for u in split_primary if u.quality_tier == "warning"]
        split_summary[split_name] = {
            "clusters": len(split_clusters),
            "primary_units": len(split_primary),
            "secondary_bound_units": len(split_secondary),
            "primary_total_chars": primary_chars,
            "estimated_tokens": int(primary_chars * 0.7),
            "clean_units": len(clean_units),
            "clean_chars": sum(u.clean_chars for u in clean_units),
            "warning_units": len(warning_units),
            "warning_chars": sum(u.clean_chars for u in warning_units),
            "platforms": dict(sorted(Counter(u.platform for u in split_primary).items())),
            "written_corpus_files": written_by_split[split_name],
            "manifest_rel_path": f"splits/{split_name}.jsonl",
            "manifest_sha256": sha256_text(manifest_text),
            "corpus_rel_dir": f"splits/{split_name}/corpus" if write_corpus else "",
        }

    # Final cross-split sanity check over serialized manifests
    total_primary_chars = sum(s["primary_total_chars"] for s in split_summary.values())
    for split_name in VALID_SPLITS:
        chars = split_summary[split_name]["primary_total_chars"]
        split_summary[split_name]["char_share"] = round(chars / total_primary_chars, 6) if total_primary_chars else 0.0

    lock_payload = {
        "schema_version": LAYER0_SCHEMA_VERSION,
        "release_tag": meta["release_tag"],
        "release_chain": meta["release_chain"],
        "split_policy": {
            "algorithm": "sha256-prefix-32bit",
            "compat": "src/synth/split-hash.ts",
            "hash_anchor": "primary_video_key",
            "atomicity": "cluster_id",
            "salt": meta["split_salt"],
            "test_ratio": meta["test_ratio"],
            "dpo_ratio": meta["dpo_ratio"],
            "train_ratio": round(1.0 - meta["test_ratio"] - meta["dpo_ratio"], 6),
        },
        "splits": split_summary,
        "prevented_cross_split_leaks": prevented_leaks,
        "generated_at": meta["generated_at"],
    }
    (out_dir / "splits.json").write_text(
        json.dumps(lock_payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    return split_summary


def write_sqlite(
    db_path: Path,
    *,
    meta: dict,
    records: list[RawRecord],
    units: list[VideoUnit],
    edges: list[NearDupEdge],
    clusters: list[dict],
) -> None:
    if db_path.exists():
        db_path.unlink()
    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript(
            """
            PRAGMA journal_mode = DELETE;
            CREATE TABLE run_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE raw_records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source_group TEXT NOT NULL,
                platform TEXT NOT NULL,
                raw_video_id TEXT NOT NULL,
                video_key TEXT NOT NULL,
                part_no INTEGER NOT NULL,
                upload_date TEXT NOT NULL,
                title TEXT NOT NULL,
                duration_sec REAL NOT NULL,
                source_url TEXT NOT NULL,
                polished_md_rel_path TEXT NOT NULL,
                status TEXT NOT NULL,
                model_id TEXT NOT NULL,
                input_chars INTEGER NOT NULL,
                output_chars INTEGER NOT NULL,
                audit_findings INTEGER NOT NULL,
                revision_applied INTEGER NOT NULL,
                updated_at TEXT NOT NULL,
                file_sha256 TEXT NOT NULL,
                body_sha256 TEXT NOT NULL,
                clean_chars INTEGER NOT NULL,
                dedup_status TEXT NOT NULL,
                dedup_reason TEXT NOT NULL
            );
            CREATE TABLE video_units (
                video_key TEXT PRIMARY KEY,
                source_group TEXT NOT NULL,
                platform TEXT NOT NULL,
                title TEXT NOT NULL,
                earliest_upload_date TEXT NOT NULL,
                latest_upload_date TEXT NOT NULL,
                part_count INTEGER NOT NULL,
                raw_record_count INTEGER NOT NULL,
                total_duration_sec REAL NOT NULL,
                status_summary TEXT NOT NULL,
                quality_tier TEXT NOT NULL,
                clean_chars INTEGER NOT NULL,
                fingerprint_chars INTEGER NOT NULL,
                body_sha256 TEXT NOT NULL,
                length_bucket TEXT NOT NULL,
                admission_status TEXT NOT NULL,
                exclusion_reason TEXT NOT NULL,
                cluster_id TEXT NOT NULL,
                cluster_role TEXT NOT NULL,
                split_status TEXT NOT NULL,
                split TEXT NOT NULL,
                split_bucket REAL,
                canonical_corpus_dir TEXT NOT NULL,
                split_corpus_dir TEXT NOT NULL
            );
            CREATE TABLE near_dup_edges (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                video_key_a TEXT NOT NULL,
                video_key_b TEXT NOT NULL,
                relation TEXT NOT NULL,
                jaccard REAL NOT NULL,
                containment REAL NOT NULL,
                cross_platform INTEGER NOT NULL,
                chars_a INTEGER NOT NULL,
                chars_b INTEGER NOT NULL,
                title_a TEXT NOT NULL,
                title_b TEXT NOT NULL
            );
            CREATE TABLE clusters (
                cluster_id TEXT PRIMARY KEY,
                primary_video_key TEXT NOT NULL,
                member_count INTEGER NOT NULL,
                platforms_json TEXT NOT NULL,
                has_cross_platform INTEGER NOT NULL,
                relations_json TEXT NOT NULL,
                total_clean_chars INTEGER NOT NULL,
                primary_clean_chars INTEGER NOT NULL,
                split TEXT NOT NULL,
                split_bucket REAL
            );
            CREATE INDEX idx_raw_video_key ON raw_records(video_key);
            CREATE INDEX idx_units_cluster ON video_units(cluster_id);
            CREATE INDEX idx_units_admission ON video_units(admission_status, cluster_role);
            CREATE INDEX idx_units_split ON video_units(split, admission_status, cluster_role);
            """
        )
        conn.executemany(
            "INSERT INTO run_meta (key, value) VALUES (?, ?)",
            [(k, json.dumps(v, ensure_ascii=False) if not isinstance(v, str) else v) for k, v in sorted(meta.items())],
        )
        conn.executemany(
            """
            INSERT INTO raw_records (
                source_group, platform, raw_video_id, video_key, part_no,
                upload_date, title, duration_sec, source_url, polished_md_rel_path,
                status, model_id, input_chars, output_chars, audit_findings,
                revision_applied, updated_at, file_sha256, body_sha256,
                clean_chars, dedup_status, dedup_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    r.source_group, r.platform, r.raw_video_id, r.video_key, r.part_no,
                    r.upload_date, r.title, r.duration_sec, r.source_url, r.polished_md_rel_path,
                    r.status, r.model_id, r.input_chars, r.output_chars, r.audit_findings,
                    r.revision_applied, r.updated_at, r.file_sha256, r.body_sha256,
                    r.clean_chars, r.dedup_status, r.dedup_reason,
                )
                for r in records
            ],
        )
        conn.executemany(
            """
            INSERT INTO video_units (
                video_key, source_group, platform, title,
                earliest_upload_date, latest_upload_date, part_count, raw_record_count,
                total_duration_sec, status_summary, quality_tier, clean_chars,
                fingerprint_chars, body_sha256, length_bucket, admission_status,
                exclusion_reason, cluster_id, cluster_role, split_status, split,
                split_bucket, canonical_corpus_dir, split_corpus_dir
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    u.video_key, u.source_group, u.platform, u.title,
                    u.earliest_upload_date, u.latest_upload_date, u.part_count, u.raw_record_count,
                    u.total_duration_sec, u.status_summary, u.quality_tier, u.clean_chars,
                    u.fingerprint_chars, u.body_sha256, u.length_bucket, u.admission_status,
                    u.exclusion_reason, u.cluster_id, u.cluster_role, u.split_status, u.split,
                    u.split_bucket, u.canonical_corpus_dir, u.split_corpus_dir,
                )
                for u in units
            ],
        )
        conn.executemany(
            """
            INSERT INTO near_dup_edges (
                video_key_a, video_key_b, relation, jaccard, containment,
                cross_platform, chars_a, chars_b, title_a, title_b
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    e.video_key_a, e.video_key_b, e.relation, e.jaccard, e.containment,
                    1 if e.cross_platform else 0, e.chars_a, e.chars_b, e.title_a, e.title_b,
                )
                for e in edges
            ],
        )
        conn.executemany(
            """
            INSERT INTO clusters (
                cluster_id, primary_video_key, member_count, platforms_json,
                has_cross_platform, relations_json, total_clean_chars, primary_clean_chars,
                split, split_bucket
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    c["cluster_id"], c["primary_video_key"], c["member_count"],
                    json.dumps(c["platforms"], ensure_ascii=False),
                    1 if c["has_cross_platform"] else 0,
                    json.dumps(c["relations"], ensure_ascii=False),
                    c["total_clean_chars"], c["primary_clean_chars"],
                    c.get("split", ""), c.get("split_bucket"),
                )
                for c in clusters
            ],
        )
        conn.commit()
    finally:
        conn.close()


def format_report(
    *,
    meta: dict,
    records: list[RawRecord],
    units: list[VideoUnit],
    edges: list[NearDupEdge],
    clusters: list[dict],
    split_summary: dict[str, dict] | None = None,
    prevented_leaks: list[dict] | None = None,
) -> str:
    dropped_raw = [r for r in records if r.dedup_status != "kept"]
    admitted = [u for u in units if u.admission_status == "admitted"]
    excluded_short = [u for u in units if u.admission_status != "admitted"]
    primary_units = [u for u in admitted if u.cluster_role == "primary"]
    secondary_units = [u for u in admitted if u.cluster_role != "primary"]
    multi_clusters = [c for c in clusters if c["member_count"] > 1]
    cross_clusters = [c for c in multi_clusters if c["has_cross_platform"]]

    by_platform = Counter(u.platform for u in primary_units)
    by_quality = Counter(u.quality_tier for u in primary_units)
    by_bucket = Counter(u.length_bucket for u in units)
    by_year = Counter((u.earliest_upload_date[:4] if u.earliest_upload_date else "unknown") for u in primary_units)
    edge_relations = Counter(e.relation for e in edges)

    primary_chars = sum(u.clean_chars for u in primary_units)
    clean_primary_chars = sum(u.clean_chars for u in primary_units if u.quality_tier == "clean")
    warning_primary_chars = sum(u.clean_chars for u in primary_units if u.quality_tier == "warning")
    release_chain_text = " -> ".join(meta.get("release_chain") or [meta["release_tag"]])
    split_assigned = meta.get("split_status") == "assigned" and split_summary is not None

    if split_assigned:
        split_status_line = (
            f"- **分区状态**：`assigned`（已按 `cluster_id` 原子硬切分，`salt={meta['split_salt']}`，"
            f"`train/dpo/test = {int(round((1 - meta['test_ratio'] - meta['dpo_ratio']) * 100))}% / "
            f"{int(round(meta['dpo_ratio'] * 100))}% / {int(round(meta['test_ratio'] * 100))}%`，"
            f"哈希锚点 `primary_video_key`，与 `src/synth/split-hash.ts` 字节级一致）"
        )
    else:
        split_status_line = "- **分区状态**：`unassigned`（本阶段尚未执行 `train` / `dpo` / `test` 三区切分）"

    lines = [
        "# Layer 0 语料治理与防泄漏分区报告" if split_assigned else "# Layer 0 语料治理与去重聚类报告",
        "",
        f"- **来源归档**：`{meta['archive_root']}`",
        f"- **发布标签**：`{meta['release_tag']}`（恢复链：`{release_chain_text}`）",
        split_status_line,
        f"- **参数**：`min_chars={meta['min_chars']}`，`shingle_size={meta['shingle_size']}`，`jaccard>={meta['jaccard_threshold']}`，`containment>={meta['containment_threshold']}`，`min_subset_chars={meta['min_subset_chars']}`",
        f"- **生成时间（UTC）**：`{meta['generated_at']}`",
        "",
        "## 1. 漏斗总览",
        "",
        "| 指标 | 数量 | 说明 |",
        "|---|---:|---|",
        f"| 原始 CSV 记录 | {len(records):,} | 跨平台目录总行数 |",
        f"| 同视频内丢弃重复项 | {len(dropped_raw):,} | 路径重复或分 P 正文完全一致 |",
        f"| 归并后独立视频单元 (`video_key`) | {len(units):,} | 多 P 已归一 |",
        f"| 过短剔除 (`< {meta['min_chars']}` 字) | {len(excluded_short):,} | 标记为 `excluded_short` |",
        f"| 准入视频单元 (`admitted`) | {len(admitted):,} | 参与跨视频去重聚类 |",
        f"| 聚类后主代表单元 (`primary`) | {len(primary_units):,} | 建议作为后续分区与 CPT/SFT 唯一主单元 |",
        f"| 聚类次级重复/切片成员 | {len(secondary_units):,} | 绑定至同一 `cluster_id`，防止跨区泄题 |",
        f"| 含重复/切片的多成员簇 | {len(multi_clusters):,} | 其中跨平台（B站 ↔ YouTube）簇 **{len(cross_clusters):,}** 个 |",
        f"| 实际写出主语料文件数 | {meta['written_corpus_files']:,} | 位于 `corpus/`（兼容 `synth` 扫描格式） |",
        "",
        "## 2. 主代表单元质量与规模分布",
        "",
        f"- **主代表总字数**：**{primary_chars:,}** 字（估算约 **{int(primary_chars * 0.7):,}** tokens）",
        f"  - `clean`（全部分 P 均为 `completed`）：**{by_quality['clean']:,}** 个视频，**{clean_primary_chars:,}** 字",
        f"  - `warning`（含 `completed_with_failures` 告警）：**{by_quality['warning']:,}** 个视频，**{warning_primary_chars:,}** 字",
        f"- **平台分布**：" + "、".join(f"`{k}`: {v:,}" for k, v in sorted(by_platform.items())),
        "",
        "### 长度分桶（全部独立视频单元）",
        "",
        "| 分桶 | 区间 | 数量 |",
        "|---|---|---:|",
        f"| `tiny` | `< {meta['min_chars']}` 字（剔除） | {by_bucket['tiny']:,} |",
        f"| `short` | `{meta['min_chars']} ~ 2,999` 字 | {by_bucket['short']:,} |",
        f"| `medium` | `3,000 ~ 9,999` 字 | {by_bucket['medium']:,} |",
        f"| `long` | `10,000 ~ 24,999` 字 | {by_bucket['long']:,} |",
        f"| `xlong` | `>= 25,000` 字 | {by_bucket['xlong']:,} |",
        "",
        "### 年份分布（主代表单元）",
        "",
        "| 年份 | 视频数 |",
        "|---|---:|",
    ]
    for year, cnt in sorted(by_year.items()):
        lines.append(f"| `{year}` | {cnt:,} |")

    lines.extend([
        "",
        "## 3. 同视频内重复丢弃记录",
        "",
    ])
    if dropped_raw:
        lines.append("| `video_key` | `raw_video_id` | 原因 | 路径 |")
        lines.append("|---|---|---|---|")
        for r in dropped_raw:
            lines.append(f"| `{r.video_key}` | `{r.raw_video_id}` | `{r.dedup_status}` | `{r.polished_md_rel_path}` |")
    else:
        lines.append("无。")

    lines.extend([
        "",
        "## 4. 过短剔除样本列表",
        "",
    ])
    if excluded_short:
        lines.append("| `video_key` | 平台 | 字数 | 日期 | 标题 |")
        lines.append("|---|---|---:|---|---|")
        for u in sorted(excluded_short, key=lambda x: x.clean_chars):
            lines.append(f"| `{u.video_key}` | `{u.platform}` | {u.clean_chars} | `{u.earliest_upload_date}` | {u.title} |")
    else:
        lines.append("无。")

    lines.extend([
        "",
        "## 5. 跨视频去重与切片聚类详情",
        "",
        "- 检出关系计数：" + (
            "、".join(f"`{k}`: {v}" for k, v in sorted(edge_relations.items()))
            if edge_relations else "无"
        ),
        "",
    ])
    if multi_clusters:
        lines.append(f"展示前 {min(30, len(multi_clusters))} 个多成员簇（完整列表见 `clusters.json`）：")
        lines.append("")
        if split_assigned:
            lines.append("| `cluster_id` | 分区 | 跨平台 | 成员数 | 关系 | 主代表标题 | 成员摘要 |")
            lines.append("|---|---|---|---:|---|---|---|")
        else:
            lines.append("| `cluster_id` | 跨平台 | 成员数 | 关系 | 主代表标题 | 成员摘要 |")
            lines.append("|---|---|---:|---|---|---|")
        for c in multi_clusters[:30]:
            primary_m = c["members"][0]
            summary = " ; ".join(
                f"`{m['video_key']}`({m['cluster_role']},{m['clean_chars']}字)"
                for m in c["members"]
            )
            rel_text = ",".join(c["relations"])
            cross_flag = "是" if c["has_cross_platform"] else "否"
            if split_assigned:
                lines.append(
                    f"| `{c['cluster_id']}` | `{c['split']}` | {cross_flag} | {c['member_count']} | `{rel_text}` | "
                    f"{primary_m['title'][:40]} | {summary} |"
                )
            else:
                lines.append(
                    f"| `{c['cluster_id']}` | {cross_flag} | {c['member_count']} | `{rel_text}` | "
                    f"{primary_m['title'][:40]} | {summary} |"
                )
    else:
        lines.append("未检出跨视频重复或切片聚类。")

    if split_assigned and split_summary is not None:
        leaks = prevented_leaks or []
        lines.extend([
            "",
            "## 6. 防泄漏三区硬切分总览（`train` / `dpo` / `test`）",
            "",
            "- 切分锁文件：`splits.json`；各分区独立清单：`splits/train.jsonl`、`splits/dpo.jsonl`、`splits/test.jsonl`",
            "- 严格隔离目录：`splits/train/corpus/`（唯一允许进入 CPT + SFT）、`splits/dpo/corpus/`（封存待 On-Policy DPO）、`splits/test/corpus/`（封存仅用于 `eval` 闭卷评测）",
            "",
            "| 分区 | 主代表簇/视频数 | 绑定次级成员数 | 总字数 | 字数占比 | 估算 tokens | `clean` / `warning` | 平台分布 | 写出文件数 |",
            "|---|---:|---:|---:|---:|---:|---|---|---:|",
        ])
        for split_name in VALID_SPLITS:
            s = split_summary[split_name]
            plat_text = ", ".join(f"{k}:{v}" for k, v in s["platforms"].items())
            lines.append(
                f"| `{split_name}` | {s['primary_units']:,} | {s['secondary_bound_units']:,} | "
                f"{s['primary_total_chars']:,} | {s['char_share'] * 100:.2f}% | {s['estimated_tokens']:,} | "
                f"{s['clean_units']:,} / {s['warning_units']:,} | {plat_text} | {s['written_corpus_files']:,} |"
            )
        lines.extend([
            "",
            f"### 聚类拦截的潜在跨区泄题（共 {len(leaks)} 项）",
            "",
        ])
        if leaks:
            lines.append("以下次级重复/切片视频若按裸 `video_key` 独立哈希会落入其他分区；现已随 `cluster_id` 强制绑定到主代表所在分区且不落盘到任何 `corpus/`：")
            lines.append("")
            lines.append("| `cluster_id` | 主代表分区 | 次级成员 `video_key` | 角色 | 裸哈希原分区 | 字数 | 标题 |")
            lines.append("|---|---|---|---|---|---:|---|")
            for item in leaks:
                lines.append(
                    f"| `{item['cluster_id']}` | `{item['primary_split']}` | `{item['member_video_key']}` | "
                    f"`{item['member_role']}` | `{item['member_raw_split']}` | {item['member_clean_chars']:,} | {item['member_title'][:40]} |"
                )
        else:
            lines.append("无次级成员的裸哈希与主代表分区冲突（仍已按 `cluster_id` 强绑定且仅导出主代表）。")

        lines.extend([
            "",
            "## 7. 下游消费红线",
            "",
            "1. **Layer 1（CPT）与 Layer 2（SFT）只能消费 `splits/train/corpus/` 与 `splits/train.jsonl`**，严禁读取 `dpo` 与 `test`。",
            "2. **`splits/dpo/` 封存**，待首版 SFT 模型产出后用于 On-Policy DPO / 偏好优化。",
            "3. **`splits/test/` 永久封存**，仅允许 `eval` 闭卷评测读取，并与 `src/synth/split-hash.ts` 保持字节级一致。",
            "",
        ])
    else:
        lines.extend([
            "",
            "## 6. 下一步建议（三区切分前检查）",
            "",
            "1. 抽查 `clusters.json` 中的跨平台簇与 `subset_clip` 簇，确认相似度阈值（`--jaccard` / `--containment`）无误报或漏报。",
            "2. 确认过短剔除列表与 `warning`（含审校告警稿）的处理策略。",
            "3. 确认无误后，使用 `--assign-splits` 以 **`cluster_id`** 为最小原子单元执行 `train / dpo / test` 三区硬切分。",
            "",
        ])
    return "\n".join(lines)


def prepare_polished_corpus(
    archive_root: Path,
    out_dir: Path,
    *,
    min_chars: int = 300,
    shingle_size: int = 5,
    jaccard_threshold: float = 0.30,
    containment_threshold: float = 0.50,
    min_subset_chars: int = 400,
    write_corpus: bool = True,
    assign_splits: bool = False,
    split_salt: str = DEFAULT_SPLIT_SALT,
    test_ratio: float = DEFAULT_TEST_RATIO,
    dpo_ratio: float = DEFAULT_DPO_RATIO,
) -> dict:
    archive_root = archive_root.resolve()
    out_dir = out_dir.resolve()
    if archive_root == out_dir or archive_root in out_dir.parents or out_dir in archive_root.parents:
        raise ValueError("archive_root and out_dir must be disjoint directories")

    release_tag, release_chain = detect_release_info(archive_root)
    records = load_raw_records(archive_root)
    units = build_video_units(records, min_chars=min_chars)
    edges = detect_near_duplicates(
        units,
        jaccard_threshold=jaccard_threshold,
        containment_threshold=containment_threshold,
        min_subset_chars=min_subset_chars,
        shingle_size=shingle_size,
    )
    clusters = build_clusters(units, edges)

    prevented_leaks: list[dict] = []
    if assign_splits:
        prevented_leaks = assign_cluster_splits(
            units,
            clusters,
            salt=split_salt,
            test_ratio=test_ratio,
            dpo_ratio=dpo_ratio,
        )
    else:
        for unit in units:
            unit.split_status = "unassigned"
            unit.split = ""
            unit.split_bucket = None
        for cluster in clusters:
            cluster["split"] = ""
            cluster["split_bucket"] = None

    out_dir.mkdir(parents=True, exist_ok=True)
    written_files = materialize_corpus_tree(out_dir, units) if write_corpus else 0

    admitted = [u for u in units if u.admission_status == "admitted"]
    primary_units = [u for u in admitted if u.cluster_role == "primary"]
    multi_clusters = [c for c in clusters if c["member_count"] > 1]
    cross_clusters = [c for c in multi_clusters if c["has_cross_platform"]]
    generated_at = datetime.now(timezone.utc).isoformat(timespec="seconds")

    meta: dict = {
        "schema_version": LAYER0_SCHEMA_VERSION,
        "archive_root": str(archive_root),
        "release_tag": release_tag,
        "release_chain": release_chain,
        "split_status": "assigned" if assign_splits else "unassigned",
        "split_salt": split_salt if assign_splits else "",
        "test_ratio": test_ratio if assign_splits else None,
        "dpo_ratio": dpo_ratio if assign_splits else None,
        "min_chars": min_chars,
        "shingle_size": shingle_size,
        "jaccard_threshold": jaccard_threshold,
        "containment_threshold": containment_threshold,
        "min_subset_chars": min_subset_chars,
        "write_corpus": write_corpus,
        "written_corpus_files": written_files,
        "raw_records": len(records),
        "dropped_intra_video_records": sum(1 for r in records if r.dedup_status != "kept"),
        "video_units": len(units),
        "admitted_units": len(admitted),
        "excluded_short_units": len(units) - len(admitted),
        "primary_units": len(primary_units),
        "secondary_cluster_units": len(admitted) - len(primary_units),
        "multi_member_clusters": len(multi_clusters),
        "cross_platform_clusters": len(cross_clusters),
        "near_dup_edges": len(edges),
        "primary_total_chars": sum(u.clean_chars for u in primary_units),
        "prevented_cross_split_leaks": len(prevented_leaks) if assign_splits else 0,
        "generated_at": generated_at,
    }

    split_summary: dict[str, dict] | None = None
    if assign_splits:
        split_summary = materialize_split_outputs(
            out_dir,
            meta=meta,
            units=units,
            clusters=clusters,
            prevented_leaks=prevented_leaks,
            write_corpus=write_corpus,
        )
        meta["splits"] = {
            name: {
                "primary_units": split_summary[name]["primary_units"],
                "secondary_bound_units": split_summary[name]["secondary_bound_units"],
                "primary_total_chars": split_summary[name]["primary_total_chars"],
                "char_share": split_summary[name]["char_share"],
            }
            for name in VALID_SPLITS
        }
    else:
        stale_splits_dir = out_dir / "splits"
        if stale_splits_dir.exists():
            shutil.rmtree(stale_splits_dir)
        stale_splits_lock = out_dir / "splits.json"
        if stale_splits_lock.exists():
            stale_splits_lock.unlink()

    write_sqlite(
        out_dir / "layer0.sqlite",
        meta=meta,
        records=records,
        units=units,
        edges=edges,
        clusters=clusters,
    )

    with (out_dir / "units.jsonl").open("w", encoding="utf-8", newline="\n") as handle:
        for u in units:
            payload = {
                "video_key": u.video_key,
                "source_group": u.source_group,
                "platform": u.platform,
                "title": u.title,
                "earliest_upload_date": u.earliest_upload_date,
                "latest_upload_date": u.latest_upload_date,
                "part_count": u.part_count,
                "raw_record_count": u.raw_record_count,
                "total_duration_sec": u.total_duration_sec,
                "status_summary": u.status_summary,
                "quality_tier": u.quality_tier,
                "clean_chars": u.clean_chars,
                "body_sha256": u.body_sha256,
                "length_bucket": u.length_bucket,
                "admission_status": u.admission_status,
                "exclusion_reason": u.exclusion_reason,
                "cluster_id": u.cluster_id,
                "cluster_role": u.cluster_role,
                "split_status": u.split_status,
                "split": u.split,
                "split_bucket": round(u.split_bucket, 8) if u.split_bucket is not None else None,
                "canonical_corpus_dir": u.canonical_corpus_dir,
                "split_corpus_dir": u.split_corpus_dir,
            }
            handle.write(json.dumps(payload, ensure_ascii=False) + "\n")

    (out_dir / "clusters.json").write_text(
        json.dumps(
            {
                "meta": meta,
                "multi_member_clusters": multi_clusters,
            },
            ensure_ascii=False,
            indent=2,
        ) + "\n",
        encoding="utf-8",
        newline="\n",
    )

    report = format_report(
        meta=meta,
        records=records,
        units=units,
        edges=edges,
        clusters=clusters,
        split_summary=split_summary,
        prevented_leaks=prevented_leaks,
    )
    (out_dir / "REPORT.md").write_text(report, encoding="utf-8", newline="\n")
    return meta


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Layer 0 preparation & optional leak-proof 3-way split for weimingzi_archive polished releases."
    )
    parser.add_argument("--archive-root", required=True, type=Path, help="Path to restored weimingzi_archive directory")
    parser.add_argument("--out", required=True, type=Path, help="Output directory for Layer 0 artifacts")
    parser.add_argument("--min-chars", type=int, default=300, help="Minimum cleaned chars for unit admission (default: 300)")
    parser.add_argument("--shingle-size", type=int, default=5, help="Character k-gram size for similarity verification (default: 5)")
    parser.add_argument("--jaccard", type=float, default=0.30, help="Exact k-gram Jaccard threshold for near_duplicate (default: 0.30)")
    parser.add_argument("--containment", type=float, default=0.50, help="Exact k-gram containment threshold for subset_clip (default: 0.50)")
    parser.add_argument("--min-subset-chars", type=int, default=400, help="Minimum shorter-doc chars for subset_clip (default: 400)")
    parser.add_argument("--assign-splits", action="store_true", help="Assign cluster-atomic train/dpo/test splits compatible with src/synth/split-hash.ts")
    parser.add_argument("--split-salt", type=str, default=DEFAULT_SPLIT_SALT, help=f"Deterministic split salt (default: {DEFAULT_SPLIT_SALT})")
    parser.add_argument("--test-ratio", type=float, default=DEFAULT_TEST_RATIO, help=f"Test split ratio in [0, 1) (default: {DEFAULT_TEST_RATIO})")
    parser.add_argument("--dpo-ratio", type=float, default=DEFAULT_DPO_RATIO, help=f"DPO split ratio in [0, 1) (default: {DEFAULT_DPO_RATIO})")
    parser.add_argument("--no-write-corpus", action="store_true", help="Skip materializing corpus/ markdown files")
    args = parser.parse_args(argv)

    summary = prepare_polished_corpus(
        args.archive_root,
        args.out,
        min_chars=args.min_chars,
        shingle_size=args.shingle_size,
        jaccard_threshold=args.jaccard,
        containment_threshold=args.containment,
        min_subset_chars=args.min_subset_chars,
        write_corpus=not args.no_write_corpus,
        assign_splits=args.assign_splits,
        split_salt=args.split_salt,
        test_ratio=args.test_ratio,
        dpo_ratio=args.dpo_ratio,
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
