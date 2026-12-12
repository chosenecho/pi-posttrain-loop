#!/usr/bin/env python3
"""
Streamed open-source replay mixer + 13-gram decontamination for ms-swift CPT.

Combines exported `weimingzi` domain CPT JSONL with open-source general replay
corpora (either local JSONL/gz shards or HuggingFace `datasets` streaming),
performs exact 13-gram decontamination against held-out and benchmark files,
splits out a disjoint `general-val` JSONL, writes a SHA-256 manifest with
ready-to-run `ms-swift` (`swift pt`) command templates, and optionally records
an audit row in `data/weimingzi-cpt.sqlite` (`export_runs`, export_kind='mix').
"""

from __future__ import annotations

import argparse
import dataclasses
import gzip
import hashlib
import json
import os
import random
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator, Sequence

WORD_TOKEN_RE = re.compile(r"[A-Za-z0-9_]+")
NON_CJK_NOISE_RE = re.compile(r"[\s\u3000\p{P}]+" if False else r"[\s\u3000，。！？、；：（）【】《》“”‘’,.!?;:()\[\]{}<>\"'`~\-—_/+*=|\\]+")

DEFAULT_HF_REPLAY_SPECS: tuple[dict[str, Any], ...] = (
    {
        "name": "cci3_hq",
        "hf_dataset": "BAAI/CCI3-HQ",
        "hf_config": None,
        "split": "train",
        "text_field": "text",
        "weight": 0.34,
        "val_group": "zh",
    },
    {
        "name": "industry_corpus2",
        "hf_dataset": "BAAI/IndustryCorpus2",
        "hf_config": None,
        "split": "train",
        "text_field": "text",
        "weight": 0.18,
        "val_group": "zh",
    },
    {
        "name": "fineweb_edu",
        "hf_dataset": "HuggingFaceFW/fineweb-edu",
        "hf_config": "sample-10BT",
        "split": "train",
        "text_field": "text",
        "weight": 0.25,
        "val_group": "en",
    },
    {
        "name": "finemath",
        "hf_dataset": "HuggingFaceTB/finemath",
        "hf_config": "finemath-4plus",
        "split": "train",
        "text_field": "text",
        "weight": 0.13,
        "val_group": "math_code",
    },
    {
        "name": "starcoder",
        "hf_dataset": "bigcode/starcoderdata",
        "hf_config": "python",
        "split": "train",
        "text_field": "content",
        "weight": 0.10,
        "val_group": "math_code",
    },
)


def estimate_tokens(text: str) -> int:
    """Tokenizer-agnostic token estimator aligned with `src/cpt/rules.ts`."""
    trimmed = text.strip()
    if not trimmed:
        return 0
    cjk = 0
    other = 0
    for ch in trimmed:
        code = ord(ch)
        if (
            (0x4E00 <= code <= 0x9FFF)
            or (0x3400 <= code <= 0x4DBF)
            or (0x3000 <= code <= 0x303F)
            or (0xFF00 <= code <= 0xFFEF)
        ):
            cjk += 1
        elif not ch.isspace():
            other += 1
    est = int(-(-(cjk * 0.72 + other * 0.32) // 1))
    return max(1, est)


def _hash_gram(gram: str) -> bytes:
    return hashlib.blake2b(gram.encode("utf-8"), digest_size=8).digest()


def extract_13gram_hashes(text: str, n: int = 13) -> Iterator[bytes]:
    """
    Yields dual-track 13-gram hashes:
    1) CJK/compact character 13-grams (whitespace & punctuation stripped)
    2) ASCII/Latin word 13-grams (lowercased)
    """
    compact = NON_CJK_NOISE_RE.sub("", text).lower()
    if len(compact) >= n:
        for i in range(0, len(compact) - n + 1):
            yield _hash_gram("c:" + compact[i : i + n])

    words = [w.lower() for w in WORD_TOKEN_RE.findall(text)]
    if len(words) >= n:
        for i in range(0, len(words) - n + 1):
            yield _hash_gram("w:" + " ".join(words[i : i + n]))


class ThirteenGramIndex:
    """Compact exact 13-gram index for held-out and benchmark decontamination."""

    def __init__(self, n: int = 13) -> None:
        self.n = n
        self._hashes: set[bytes] = set()
        self.indexed_docs = 0

    def add_text(self, text: str) -> None:
        if not text or not text.strip():
            return
        self.indexed_docs += 1
        for digest in extract_13gram_hashes(text, self.n):
            self._hashes.add(digest)

    def add_file(self, path: Path) -> int:
        added = 0
        for text in iter_texts_from_any_file(path):
            self.add_text(text)
            added += 1
        return added

    def is_contaminated(self, text: str) -> bool:
        if not self._hashes:
            return False
        for digest in extract_13gram_hashes(text, self.n):
            if digest in self._hashes:
                return True
        return False

    @property
    def size(self) -> int:
        return len(self._hashes)


def _extract_strings_from_json_obj(obj: Any) -> list[str]:
    if isinstance(obj, str):
        return [obj] if obj.strip() else []
    if isinstance(obj, dict):
        # Prefer standard text/prompt/question fields when present
        preferred = []
        for key in ("text", "content", "question", "prompt", "instruction", "input", "problem", "body"):
            val = obj.get(key)
            if isinstance(val, str) and val.strip():
                preferred.append(val)
        if preferred:
            return preferred
        out: list[str] = []
        for val in obj.values():
            out.extend(_extract_strings_from_json_obj(val))
        return out
    if isinstance(obj, list):
        out = []
        for item in obj:
            out.extend(_extract_strings_from_json_obj(item))
        return out
    return []


def _open_text(path: Path):
    if path.suffix.lower() == ".gz":
        return gzip.open(path, "rt", encoding="utf-8")
    return path.open("r", encoding="utf-8")


def iter_texts_from_any_file(path: Path) -> Iterator[str]:
    suffix = path.suffix.lower()
    if suffix == ".jsonl" or path.name.lower().endswith(".jsonl.gz"):
        with _open_text(path) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                obj = json.loads(line)
                for text in _extract_strings_from_json_obj(obj):
                    yield text
    elif suffix == ".json":
        with _open_text(path) as f:
            obj = json.load(f)
        for text in _extract_strings_from_json_obj(obj):
            yield text
    else:
        with _open_text(path) as f:
            content = f.read()
        if content.strip():
            yield content


@dataclasses.dataclass(frozen=True)
class ReplaySourceSpec:
    name: str
    weight: float
    val_group: str = "general"
    local_path: Path | None = None
    hf_dataset: str | None = None
    hf_config: str | None = None
    split: str = "train"
    text_field: str = "text"


def parse_local_replay_spec(raw: str) -> ReplaySourceSpec:
    """
    Parses `<name>=<path>:<weight>[:<val_group>]`.
    Handles Windows drive letters like `C:\\path\\file.jsonl`.
    """
    if "=" not in raw:
        raise ValueError(f"Invalid --replay-source '{raw}': expected name=path:weight[:val_group]")
    name, rest = raw.split("=", 1)
    name = name.strip()
    if not name:
        raise ValueError(f"Empty source name in '{raw}'")

    parts = rest.rsplit(":", 2)
    val_group = "general"
    if len(parts) == 3:
        try:
            weight = float(parts[1])
            path_str = parts[0]
            val_group = parts[2].strip() or "general"
        except ValueError:
            path_str, weight_str = rest.rsplit(":", 1)
            weight = float(weight_str)
    elif len(parts) == 2:
        path_str, weight_str = parts
        weight = float(weight_str)
    else:
        raise ValueError(f"Invalid --replay-source '{raw}': missing :weight")

    if weight <= 0:
        raise ValueError(f"Replay source weight must be > 0 for '{name}'")
    return ReplaySourceSpec(
        name=name,
        weight=weight,
        val_group=val_group,
        local_path=Path(path_str),
    )


def iter_replay_records(spec: ReplaySourceSpec, hf_token: str | None = None) -> Iterator[str]:
    if spec.local_path is not None:
        p = spec.local_path
        files = sorted(p.rglob("*.jsonl*")) if p.is_dir() else [p]
        for file_path in files:
            with _open_text(file_path) as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    obj = json.loads(line)
                    text = obj.get(spec.text_field) or obj.get("text") or obj.get("content")
                    if isinstance(text, str) and text.strip():
                        yield text.strip()
        return

    if not spec.hf_dataset:
        raise ValueError(f"Replay source '{spec.name}' has neither local_path nor hf_dataset")

    try:
        from datasets import load_dataset  # type: ignore
    except ImportError as exc:
        raise RuntimeError(
            "Streaming HuggingFace replay sources requires `pip install datasets`. "
            "For offline mixing, pass local JSONL files via `--replay-source name=path:weight`."
        ) from exc

    kwargs: dict[str, Any] = {"split": spec.split, "streaming": True}
    if hf_token:
        kwargs["token"] = hf_token
    ds = (
        load_dataset(spec.hf_dataset, spec.hf_config, **kwargs)
        if spec.hf_config
        else load_dataset(spec.hf_dataset, **kwargs)
    )
    for row in ds:
        text = row.get(spec.text_field) or row.get("text") or row.get("content")
        if isinstance(text, str) and text.strip():
            yield text.strip()


def load_domain_records(domain_jsonl: Path, tier_a_upsample: float = 1.0, seed: int = 42) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    with _open_text(domain_jsonl) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            text = row.get("text")
            if not isinstance(text, str) or not text.strip():
                continue
            est = int(row.get("est_tokens") or estimate_tokens(text))
            normalized = {
                "text": text,
                "source": str(row.get("source") or "weimingzi"),
                "view": str(row.get("view") or "v0_source"),
                "tier": row.get("tier"),
                "cluster_id": row.get("cluster_id"),
                "est_tokens": est,
            }
            records.append(normalized)

    if tier_a_upsample > 1.0:
        rng = random.Random(seed)
        tier_a = [r for r in records if r.get("tier") == "A"]
        extra_copies = int(tier_a_upsample) - 1
        frac = tier_a_upsample - int(tier_a_upsample)
        for _ in range(extra_copies):
            records.extend(tier_a)
        if frac > 0 and tier_a:
            k = int(round(len(tier_a) * frac))
            if k > 0:
                records.extend(rng.sample(tier_a, min(k, len(tier_a))))

    return records


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def record_mix_export_run(
    db_path: Path,
    *,
    output_path: Path,
    manifest_path: Path,
    output_sha256: str,
    record_count: int,
    total_chars: int,
    est_tokens: int,
    filter_policy: dict[str, Any],
    stats: dict[str, Any],
) -> int:
    conn = sqlite3.connect(str(db_path))
    try:
        cur = conn.cursor()
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        cur.execute(
            """
            INSERT INTO export_runs (
              run_id, export_kind, output_path, manifest_path, output_sha256,
              record_count, total_chars, est_tokens, filter_policy_json, stats_json, created_at
            ) VALUES (NULL, 'mix', ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                str(output_path.resolve()),
                str(manifest_path.resolve()),
                output_sha256,
                record_count,
                total_chars,
                est_tokens,
                json.dumps(filter_policy, ensure_ascii=False),
                json.dumps(stats, ensure_ascii=False),
                now,
            ),
        )
        conn.commit()
        return int(cur.lastrowid)
    finally:
        conn.close()


def _collect_replay(spec: ReplaySourceSpec, texts: Iterator[str], index: ThirteenGramIndex,
                    min_chars: int, train: list, val: list, train_budget: int, val_budget: int) -> dict[str, int]:
    """Allocate whole documents to validation first, then training, per source."""
    stats = dict(train_records=0, train_tokens=0, val_records=0, val_tokens=0,
                 decontaminated=0, short_skipped=0)
    for text in texts:
        if stats["train_tokens"] >= train_budget and stats["val_tokens"] >= val_budget:
            break
        if len(text) < min_chars:
            stats["short_skipped"] += 1
            continue
        if index.is_contaminated(text):
            stats["decontaminated"] += 1
            continue
        tokens = estimate_tokens(text)
        split, target = ("val", val) if stats["val_tokens"] < val_budget else ("train", train)
        target.append({
            "text": text, "source": spec.name, "view": "replay", "cluster_id": None,
            "est_tokens": tokens, "val_group": spec.val_group,
        })
        stats[f"{split}_tokens"] += tokens
        stats[f"{split}_records"] += 1
    return stats


def _write_split(path: Path, rows: list[dict[str, Any]]) -> tuple[int, int]:
    chars = tokens = 0
    with path.open("w", encoding="utf-8", newline="\n") as stream:
        for row in rows:
            chars += len(row["text"])
            tokens += row["est_tokens"]
            stream.write(json.dumps(row, ensure_ascii=False) + "\n")
    return chars, tokens


def _validate_outputs(outputs: Sequence[Path], inputs: Sequence[Path]) -> None:
    protected = {path.resolve() for path in inputs}
    for output in outputs:
        path = output.resolve()
        if path in protected or (path.exists() and any(p.exists() and path.samefile(p) for p in protected)):
            raise ValueError(f"output_path_conflict: {output} aliases an input or another output")
        protected.add(path)


def mix_replay_corpus(
    *,
    domain_jsonl: Path,
    out_train: Path,
    out_general_val: Path,
    out_manifest: Path,
    replay_specs: Sequence[ReplaySourceSpec],
    heldout_jsonl: Path | None = None,
    decontam_files: Sequence[Path] = (),
    domain_ratio: float = 0.25,
    total_tokens: int | None = None,
    val_tokens: int = 3_000_000,
    tier_a_upsample: float = 1.0,
    min_doc_chars: int = 120,
    seed: int = 42,
    cpt_db: Path | None = None,
    hf_token: str | None = None,
) -> dict[str, Any]:
    if not (0.05 <= domain_ratio <= 0.95):
        raise ValueError("--domain-ratio must be in [0.05, 0.95]")
    if not replay_specs:
        raise ValueError("At least one replay source must be configured")

    inputs = [domain_jsonl, *decontam_files]
    inputs.extend(spec.local_path for spec in replay_specs if spec.local_path is not None)
    if heldout_jsonl is not None:
        if not heldout_jsonl.is_file():
            raise FileNotFoundError(f"--heldout must be an existing file: {heldout_jsonl}")
        inputs.append(heldout_jsonl)
    if cpt_db is not None:
        inputs.extend(Path(str(cpt_db) + suffix) for suffix in ("", "-wal", "-shm", "-journal"))
    _validate_outputs([out_train, out_general_val, out_manifest], inputs)

    all_train = load_domain_records(domain_jsonl, tier_a_upsample=tier_a_upsample, seed=seed)
    domain_tokens = sum(r["est_tokens"] for r in all_train)
    if domain_tokens <= 0:
        raise ValueError(f"No valid domain records found in {domain_jsonl}")

    target_total_tokens = total_tokens if total_tokens is not None else int(round(domain_tokens / domain_ratio))
    target_replay_tokens = max(0, target_total_tokens - domain_tokens)
    # Prevent val_tokens from starving tiny/pilot mixes
    effective_val_tokens = min(val_tokens, max(0, int(round(target_replay_tokens * 0.2))))

    # Build 13-gram decontamination index
    decontam = ThirteenGramIndex(n=13)
    decontam_sources: list[dict[str, Any]] = []
    if heldout_jsonl is not None and heldout_jsonl.stat().st_size > 0:
        docs = decontam.add_file(heldout_jsonl)
        decontam_sources.append({"path": str(heldout_jsonl.resolve()), "docs": docs})
    for df in decontam_files:
        if not df.exists():
            raise FileNotFoundError(f"Decontamination file not found: {df}")
        docs = decontam.add_file(df)
        decontam_sources.append({"path": str(df.resolve()), "docs": docs})

    total_weight = sum(s.weight for s in replay_specs)
    domain_count = len(all_train)
    replay_val: list[dict[str, Any]] = []
    source_stats: dict[str, dict[str, int]] = {}
    total_decontaminated = 0

    for spec in replay_specs:
        share = spec.weight / total_weight
        stats = _collect_replay(
            spec, iter_replay_records(spec, hf_token=hf_token), decontam, min_doc_chars,
            all_train, replay_val, round(target_replay_tokens * share), round(effective_val_tokens * share),
        )
        source_stats[spec.name] = stats
        total_decontaminated += stats["decontaminated"]

    rng = random.Random(seed)
    rng.shuffle(all_train)
    rng.shuffle(replay_val)

    out_train.parent.mkdir(parents=True, exist_ok=True)
    out_general_val.parent.mkdir(parents=True, exist_ok=True)
    out_manifest.parent.mkdir(parents=True, exist_ok=True)

    train_chars, train_tokens = _write_split(out_train, all_train)
    val_chars, val_tokens_actual = _write_split(out_general_val, replay_val)

    actual_domain_ratio = round(domain_tokens / train_tokens, 4) if train_tokens > 0 else 0.0
    train_sha = sha256_file(out_train)
    val_sha = sha256_file(out_general_val)

    filter_policy = {
        "domain_ratio_target": domain_ratio,
        "total_tokens_target": target_total_tokens,
        "val_tokens_target": effective_val_tokens,
        "tier_a_upsample": tier_a_upsample,
        "min_doc_chars": min_doc_chars,
        "seed": seed,
        "decontam_ngram": 13,
        "decontam_sources": decontam_sources,
        "decontam_index_hashes": decontam.size,
    }
    stats = {
        "train_records": len(all_train),
        "train_chars": train_chars,
        "train_est_tokens": train_tokens,
        "domain_records": domain_count,
        "domain_est_tokens": domain_tokens,
        "replay_train_records": len(all_train) - domain_count,
        "replay_train_est_tokens": train_tokens - domain_tokens,
        "actual_domain_ratio": actual_domain_ratio,
        "general_val_records": len(replay_val),
        "general_val_chars": val_chars,
        "general_val_est_tokens": val_tokens_actual,
        "total_decontaminated": total_decontaminated,
        "by_replay_source": source_stats,
    }

    manifest = {
        "schema": "pi-posttrain-loop.cpt-mix.v1",
        "framework": "ms-swift",
        "datasetFormat": {
            "column": "text",
            "run1CommandHint": (
                f"swift pt --model <BASE_MODEL_27B> "
                f"--dataset {out_train.resolve()} "
                f"--val_dataset {heldout_jsonl.resolve() if heldout_jsonl else out_general_val.resolve()} "
                f"--train_type lora --torch_dtype bfloat16 --target_modules all-linear "
                f"--lora_rank 64 --lora_alpha 128 --use_rslora true "
                f"--packing true --max_length 4096 --learning_rate 8e-5 "
                f"--warmup_ratio 0.05 --lr_scheduler_type cosine --num_train_epochs 1 "
                f"--eval_steps 150 --save_steps 150 --output_dir output/models/cpt-run1-r64"
            ),
        },
        "trainOut": str(out_train.resolve()),
        "generalValOut": str(out_general_val.resolve()),
        "filterPolicy": filter_policy,
        "stats": stats,
        "publication": {
            "version": 1,
            "files": [
                {"path": str(out_train.resolve()), "sha256": train_sha, "bytes": out_train.stat().st_size},
                {"path": str(out_general_val.resolve()), "sha256": val_sha, "bytes": out_general_val.stat().st_size},
            ],
        },
    }

    with out_manifest.open("w", encoding="utf-8", newline="\n") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write("\n")

    export_run_id: int | None = None
    if cpt_db is not None and cpt_db.exists():
        export_run_id = record_mix_export_run(
            cpt_db,
            output_path=out_train,
            manifest_path=out_manifest,
            output_sha256=train_sha,
            record_count=len(all_train),
            total_chars=train_chars,
            est_tokens=train_tokens,
            filter_policy=filter_policy,
            stats=stats,
        )
        manifest["exportRunId"] = export_run_id

    return manifest


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Mix weimingzi CPT domain JSONL with streamed/local open-source replay corpora + 13-gram decontamination."
    )
    parser.add_argument("--domain", type=Path, required=True, help="Exported weimingzi domain train JSONL")
    parser.add_argument("--heldout", type=Path, default=None, help="Exported weimingzi heldout JSONL for 13-gram decontam")
    parser.add_argument(
        "--decontam-file",
        type=Path,
        action="append",
        default=[],
        help="Additional benchmark file (JSONL/JSON/TXT) for 13-gram decontamination (repeatable)",
    )
    parser.add_argument(
        "--replay-source",
        action="append",
        default=[],
        help="Local replay source spec `name=path:weight[:val_group]` (repeatable; omits HF streaming when provided)",
    )
    parser.add_argument("--out-train", type=Path, default=Path("output/cpt/mixes/mix-v1.train.jsonl"))
    parser.add_argument("--out-val", type=Path, default=Path("output/cpt/mixes/mix-v1.general-val.jsonl"))
    parser.add_argument("--out-manifest", type=Path, default=Path("output/cpt/mixes/mix-v1.manifest.json"))
    parser.add_argument("--domain-ratio", type=float, default=0.25, help="Target domain token ratio (default: 0.25)")
    parser.add_argument("--total-tokens", type=int, default=None, help="Explicit total token budget (overrides ratio-derived total)")
    parser.add_argument("--val-tokens", type=int, default=3_000_000, help="Target general-val token budget (default: 3000000)")
    parser.add_argument("--tier-a-upsample", type=float, default=1.0, help="Optional upsampling factor for Tier-A records (e.g. 1.2)")
    parser.add_argument("--min-doc-chars", type=int, default=120, help="Skip replay docs shorter than this (default: 120)")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--cpt-db", type=Path, default=None, help="Optional CPT SQLite DB to record export_runs (kind='mix')")
    parser.add_argument("--hf-endpoint", type=str, default=None, help="Optional HF mirror URL (sets HF_ENDPOINT)")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_arg_parser().parse_args(argv)
    if args.hf_endpoint:
        os.environ["HF_ENDPOINT"] = args.hf_endpoint

    if args.replay_source:
        specs = [parse_local_replay_spec(raw) for raw in args.replay_source]
    else:
        specs = [
            ReplaySourceSpec(
                name=d["name"],
                weight=d["weight"],
                val_group=d["val_group"],
                hf_dataset=d["hf_dataset"],
                hf_config=d["hf_config"],
                split=d["split"],
                text_field=d["text_field"],
            )
            for d in DEFAULT_HF_REPLAY_SPECS
        ]

    manifest = mix_replay_corpus(
        domain_jsonl=args.domain,
        out_train=args.out_train,
        out_general_val=args.out_val,
        out_manifest=args.out_manifest,
        replay_specs=specs,
        heldout_jsonl=args.heldout,
        decontam_files=args.decontam_file,
        domain_ratio=args.domain_ratio,
        total_tokens=args.total_tokens,
        val_tokens=args.val_tokens,
        tier_a_upsample=args.tier_a_upsample,
        min_doc_chars=args.min_doc_chars,
        seed=args.seed,
        cpt_db=args.cpt_db,
        hf_token=os.environ.get("HF_TOKEN"),
    )
    print(json.dumps(manifest, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
