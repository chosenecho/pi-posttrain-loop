#!/usr/bin/env python3
"""Prepare and publish pi-posttrain-loop Weimingzi CoT dataset to ModelScope.

Subcommands:
  prepare  Validate CoT train/val JSONL and manifest, extract a lightweight sanitized
           database state summary (manifests/db-state-summary.json), sanitize local
           paths, run security/PII/leakage checks, assemble output/modelscope-cot-release/,
           and generate README.md (ModelScope Dataset Card) + manifests/SHA256SUMS.txt.
  upload   Re-verify the prepared release folder and upload it to a standalone
           ModelScope dataset repository.
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from pathlib import Path
from typing import Any, Iterable

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import modelscope_release as base  # noqa: E402
import publish_modelscope_sft as sft_pub  # noqa: E402

REPO_ROOT = SCRIPT_DIR.parent
DEFAULT_RELEASE_DIR = REPO_ROOT / "output" / "modelscope-cot-release"
DEFAULT_SOURCES = {
    "train": REPO_ROOT / "output" / "train-cot.jsonl",
    "val": REPO_ROOT / "output" / "val-cot.jsonl",
    "manifest": REPO_ROOT / "output" / "train-cot.jsonl.manifest.json",
    "db": REPO_ROOT / "data" / "weimingzi-sft-cot.sqlite",
}

RELEASE_FILES = (
    "README.md",
    "data/cot/train.jsonl",
    "data/cot/val.jsonl",
    "manifests/cot-manifest.json",
    "manifests/db-state-summary.json",
    "manifests/SHA256SUMS.txt",
)
CHECKSUM_FILES = RELEASE_FILES[1:5]

format_size = base.dataset_size
sha256_file = base.sha256_file


THINK_OPEN = "<think>"
THINK_CLOSE = "</think>"


def validate_cot_jsonl(path: Path, label: str) -> dict[str, Any]:
    """Validate the public inline CoT contract, including history and final-target placement."""
    stats = sft_pub.validate_sft_jsonl(path, label)
    think_chars: list[int] = []
    for line_no, _, obj in base.dataset_rows(path, label, {"messages"}, sft_pub.ALLOWED_TOP_KEYS):
        messages = obj["messages"]
        for message in messages[:-1]:
            if message.get("role") == "assistant":
                content = message.get("content")
                if isinstance(content, str) and (THINK_OPEN in content or THINK_CLOSE in content):
                    base.fail(label, "history_reasoning_present", line_no)

        last = messages[-1]
        if last.get("role") != "assistant" or not isinstance(last.get("content"), str):
            base.fail(label, "invalid_last_assistant", line_no)
        content = last["content"]
        if content.count(THINK_OPEN) != 1 or content.count(THINK_CLOSE) != 1:
            base.fail(label, "invalid_think_block", line_no)

        think_start = content.find(THINK_OPEN)
        think_end = content.find(THINK_CLOSE)
        if think_end < think_start:
            base.fail(label, "invalid_think_order", line_no)
        if content[:think_start].strip():
            base.fail(label, "invalid_think_position", line_no)
        reasoning_start = think_start + len(THINK_OPEN)
        reasoning = content[reasoning_start:think_end].strip()
        if not reasoning:
            base.fail(label, "empty_think", line_no)
        if not content[think_end + len(THINK_CLOSE):].strip():
            base.fail(label, "missing_final_answer", line_no)
        think_chars.append(len(reasoning))

    think_chars.sort()
    stats["think_char_percentiles"] = {
        "min": think_chars[0],
        "p50": base.percentile(think_chars, 50),
        "p95": base.percentile(think_chars, 95),
        "max": think_chars[-1],
    }
    return stats
def build_cot_db_summary(db_path: Path) -> dict[str, Any]:
    """Extend SFT DB state summary with aggregate-only CoT coverage counts."""
    summary = sft_pub.build_db_state_summary(db_path)
    uri = f"file:{db_path.resolve().as_posix()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    try:
        cur = conn.cursor()
        passed_attempts = cur.execute(
            "SELECT COUNT(DISTINCT attempt_id) FROM cot_traces "
            "WHERE status='completed' AND decision='pass' AND reasoning IS NOT NULL"
        ).fetchone()[0]
        cot_runs = cur.execute("SELECT COUNT(*) FROM cot_runs").fetchone()[0]
        summary["schema"] = "pi-posttrain-loop.cot-db-state-summary.v1"
        summary["cot"] = {
            "passedUniqueAttempts": int(passed_attempts),
            "cotRunsCount": int(cot_runs),
        }
        return summary
    finally:
        conn.close()


def sanitize_cot_manifest(
    raw_manifest: dict[str, Any],
    train_stats: dict[str, Any],
    val_stats: dict[str, Any],
    redaction_counts: dict[str, int],
    dropped_counts: dict[str, int],
) -> dict[str, Any]:
    """Strip local absolute paths while preserving full CoT provenance & export policy."""
    return {
        "schema": "pi-posttrain-loop.cot-export.v1",
        "framework": "ms-swift",
        "exportedAt": raw_manifest.get("exportedAt"),
        "expandTurns": bool(raw_manifest.get("expandTurns", True)),
        "format": raw_manifest.get("format", "inline"),
        "toolThoughtPolicy": raw_manifest.get("toolThoughtPolicy", "omit"),
        "trainingProjectionVersion": raw_manifest.get("trainingProjectionVersion", ""),
        "materialCount": raw_manifest.get("materialCount", 0),
        "trainVideoCount": raw_manifest.get("trainVideoCount", 0),
        "valVideoCount": raw_manifest.get("valVideoCount", 0),
        "exportedTrainSamples": train_stats["lines"],
        "exportedValSamples": val_stats["lines"],
        "profileDistribution": raw_manifest.get("profileDistribution", {}),
        "turnNoDistribution": raw_manifest.get("turnNoDistribution", {}),
        "tierDistribution": raw_manifest.get("tierDistribution", {}),
        "shuffled": bool(raw_manifest.get("shuffled", True)),
        **({"seed": raw_manifest["seed"]} if "seed" in raw_manifest else {}),
        "trainStatistics": {
            "estTokens": train_stats["est_tokens"],
            "thinkCharPercentiles": train_stats["think_char_percentiles"],
            "assistantCharPercentiles": train_stats["assistant_char_percentiles"],
            "samplesWithToolsDeclaration": train_stats["samples_with_tools"],
            "samplesWithToolCalls": train_stats["samples_with_tool_calls"],
            "totalToolCalls": train_stats["tool_call_count"],
            "toolFamilyBalance": train_stats["tool_family_balance"],
        },
        "valStatistics": {
            "estTokens": val_stats["est_tokens"],
            "thinkCharPercentiles": val_stats["think_char_percentiles"],
            "assistantCharPercentiles": val_stats["assistant_char_percentiles"],
        },
        "sanitization": {
            "strictZeroLeakVerified": True,
            "droppedSamplesByReason": dropped_counts,
            "redactionsByRoleAndCategory": redaction_counts,
        },
        "sourceFiles": {
            "train": "data/cot/train.jsonl",
            "validation": "data/cot/val.jsonl",
        },
        "commandHint": (
            "swift sft --model <BASE_MODEL> --dataset data/cot/train.jsonl "
            "--val_dataset data/cot/val.jsonl --loss_scale last_round "
            "--train_type lora --lora_rank 64 --lora_alpha 128 --use_rslora true "
            "--target_modules all-linear --max_length 12288 --torch_dtype bfloat16"
        ),
        "publication": {
            "version": 1,
            "files": [
                {"packagedPath": "data/cot/train.jsonl", "sha256": train_stats["sha256"], "bytes": train_stats["bytes"]},
                {"packagedPath": "data/cot/val.jsonl", "sha256": val_stats["sha256"], "bytes": val_stats["bytes"]},
            ],
        },
    }


def render_readme(
    *,
    repo_id: str,
    train_stats: dict[str, Any],
    val_stats: dict[str, Any],
    manifest: dict[str, Any],
    db_summary: dict[str, Any],
) -> str:
    display_repo = repo_id.strip() or "chosenecho/weimingzi-cot"
    total_samples = train_stats["lines"] + val_stats["lines"]
    prof_dist = manifest.get("profileDistribution", {})
    tier_dist = manifest.get("tierDistribution", {})
    turn_dist = manifest.get("turnNoDistribution", {})
    et = train_stats["est_tokens"]
    tp = train_stats["think_char_percentiles"]
    cot_cov = db_summary.get("cot", {})

    prof_lines = "\n".join(
        f"| `{p}` | {int(prof_dist.get(p, 0)):,} |"
        for p in sft_pub.PROFILE_ORDER
        if int(prof_dist.get(p, 0)) > 0
    )

    return f"""---
license: other
language:
  - zh
task_categories:
  - text-generation
tags:
  - cot
  - reasoning
  - sft
  - multi-turn
  - tool-use
  - chinese
  - philosophy
  - ms-swift
pretty_name: pi-posttrain-loop Weimingzi CoT Dataset
configs:
  - config_name: cot
    default: true
    data_files:
      - split: train
        path: data/cot/train.jsonl
      - split: validation
        path: data/cot/val.jsonl
---

# pi-posttrain-loop 未明子脱稿思考链（CoT）数据集

本数据集由开源数据工程流水线 [pi-posttrain-loop](https://github.com/chosenecho/pi-posttrain-loop) 构建，面向思考型大语言模型的**脱稿内省推理（Chain-of-Thought）与多轮克制型工具调用微调**，采用 `ms-swift` `inline` 格式（末轮 `assistant` 附带 `<think>\\n...\\n</think>\\n\\n`，历史轮次保持纯正文）。

数据集基于全库通过质检的 SFT 对话进行**源文本盲化逆向思考补写**与独立 `cot-judge` 多轮返工验收（共覆盖 **{cot_cov.get('passedUniqueAttempts', total_samples):,}** 轮通过质检的思考链），按轮展开并按视频（`videoKey`）零泄漏切分训练/验证集，共导出 **{total_samples:,}** 条训练与验证样本。

> **状态与隐私边界**：本公开仓库仅发布脱敏校验后的 `data/cot/train.jsonl`、`data/cot/val.jsonl` 与轻量元数据摘要（`manifests/cot-manifest.json`、`manifests/db-state-summary.json`、`manifests/SHA256SUMS.txt`），不包含原始 SQLite 工作库、原稿全文或任何本地路径/凭证信息。

---

## 1. 仓库目录与切分概览

```text
.
├── README.md
├── data/
│   └── cot/
│       ├── train.jsonl              # CoT 训练集（{train_stats['lines']:,} 条，{format_size(train_stats['bytes'])}，{manifest.get('trainVideoCount', 0):,} 个视频）
│       └── val.jsonl                # CoT 验证集（{val_stats['lines']:,} 条，{format_size(val_stats['bytes'])}，{manifest.get('valVideoCount', 0):,} 个视频，按 videoKey 独立留出）
└── manifests/
    ├── cot-manifest.json            # 导出策略、分布统计与校验摘要（已脱敏）
    ├── db-state-summary.json        # 轻量数据库状态摘要（含 CoT 与 SFT 覆盖率）
    └── SHA256SUMS.txt               # 全发布文件 SHA-256 校验清单
```

---

## 2. 样本构成与分布

- **展开与格式策略**：`expandTurns={manifest['expandTurns']}`，`format={manifest['format']}`，`toolThoughtPolicy={manifest['toolThoughtPolicy']}`（历史 `assistant` 轮次不带 `<think>`，仅末轮承载脱稿 `<think>`，适配 `ms-swift --loss_scale last_round`）。
- **思考长度分布（训练集 `<think>` 字符数）**：`Min={tp['min']}` / `P50={tp['p50']}` / `P95={tp['p95']}` / `Max={tp['max']}`。
- **思考档位分布**：`short`: {int(tier_dist.get('short', 0)):,} / `medium`: {int(tier_dist.get('medium', 0)):,} / `long`: {int(tier_dist.get('long', 0)):,}。
- **目标轮次分布**：第 1 轮 {int(turn_dist.get('1', 0)):,} / 第 2 轮 {int(turn_dist.get('2', 0)):,} / 第 3 轮 {int(turn_dist.get('3', 0)):,}。
- **Token 估算分布（训练集）**：`P50 ≈ {et['p50']:,}` / `P95 ≈ {et['p95']:,}` / `P99 ≈ {et['p99']:,}` / `Max ≈ {et['max']:,}`（`>8,192`: {et['gt8192']:,} 条，`>12,288`: {et['gt12288']:,} 条）。

| 来源档位 (`profile`) | 导出样本数 |
| :--- | ---: |
{prof_lines}

---

## 3. 快速使用

### 3.1 使用 ModelScope CLI 下载

```bash
pip install modelscope
modelscope download --dataset {display_repo} --local_dir ./weimingzi-cot-dataset
```

### 3.2 `ms-swift` 微调示例

```bash
{manifest['commandHint']}
```

---

## 4. 校验与合规说明

1. **完整性校验**：下载后可通过 `manifests/SHA256SUMS.txt` 核验所有文件 SHA-256 哈希。
2. **安全与隐私扫描**：发布前已对全部 JSONL、Manifest 与文档执行自动化密钥、绝对路径与敏感信息扫描；工具外部抓取片段中的敏感模式已脱敏，且任何 `assistant` 正文触发 PII 命中的样本均已直接剔除。
3. **使用与权利反馈**：本数据集仅用于大语言模型对齐与科研实验；如相关权利人认为内容存在不妥，请通过仓库渠道联系处理。
"""


def release_inventory_cot(root: Path, *, require_complete: bool = True) -> list[Path]:
    base.check_path_components(root)
    if not root.is_dir():
        if require_complete:
            base.fail("release", "missing_directory")
        return []
    allowed_dirs = {str(Path(f).parent).replace("\\", "/") for f in RELEASE_FILES}
    allowed_dirs |= {"data", "manifests", "data/cot"}
    found: list[Path] = []
    for item in sorted(root.rglob("*")):
        rel = item.relative_to(root).as_posix()
        if rel == base.CACHE_NAME or rel.startswith(base.CACHE_NAME + "/"):
            continue
        if base.is_link(item):
            base.fail("release", "linked_path")
        if item.is_dir():
            if rel not in allowed_dirs:
                base.fail("release", "unexpected_directory")
            continue
        if rel not in RELEASE_FILES:
            base.fail("release", "unexpected_file")
        found.append(item)
    if require_complete and {p.relative_to(root).as_posix() for p in found} != set(RELEASE_FILES):
        base.fail("release", "incomplete_release")
    return [root / rel for rel in RELEASE_FILES if rel in found]


def scan_release_cot(
    release_dir: Path,
    *,
    review_path: str | None,
    secrets: Iterable[str],
    allow_pii_in_corpus: bool = False,
) -> dict[str, Any]:
    files = release_inventory_cot(release_dir, require_complete=True)
    reviews = base.load_reviews(review_path, release_dir)
    train_stats = validate_cot_jsonl(release_dir / "data/cot/train.jsonl", "data/cot/train.jsonl")
    val_stats = validate_cot_jsonl(release_dir / "data/cot/val.jsonl", "data/cot/val.jsonl")
    base.verify_dataset_checksums(release_dir, CHECKSUM_FILES, allow_blank_lines=False)
    hits, examples = base.scan_dataset_files(
        release_dir, files, reviews, secrets, allow_pii_in_corpus=allow_pii_in_corpus, object_manifests=False,
    )
    return {"train": train_stats, "val": val_stats, "pii_hits_ignored": hits, "pii_hit_samples": examples}


def cmd_prepare(args: argparse.Namespace) -> int:
    release_dir = Path(args.release_dir).absolute()
    release_inventory_cot(release_dir, require_complete=False)
    secrets = base.configured_secrets(args)

    train_src = Path(args.train).resolve()
    val_src = Path(args.val).resolve()
    manifest_src = Path(args.manifest).resolve()
    db_src = Path(args.db).resolve()

    (release_dir / "data" / "cot").mkdir(parents=True, exist_ok=True)
    (release_dir / "manifests").mkdir(parents=True, exist_ok=True)
    packaged_train = release_dir / "data/cot/train.jsonl"
    packaged_val = release_dir / "data/cot/val.jsonl"

    print("[1/6] Sanitizing & validating CoT train/val JSONL for public release...")
    train_redactions, train_dropped = sft_pub.sanitize_sft_jsonl(train_src, packaged_train)
    val_redactions, val_dropped = sft_pub.sanitize_sft_jsonl(val_src, packaged_val)
    redaction_counts: dict[str, int] = dict(train_redactions)
    for k, v in val_redactions.items():
        redaction_counts[k] = redaction_counts.get(k, 0) + v
    dropped_counts = {
        k: train_dropped.get(k, 0) + val_dropped.get(k, 0)
        for k in set(train_dropped) | set(val_dropped)
    }

    train_stats = validate_cot_jsonl(packaged_train, "data/cot/train.jsonl")
    val_stats = validate_cot_jsonl(packaged_val, "data/cot/val.jsonl")

    print("[2/6] Building sanitized lightweight DB state summary...")
    db_summary = build_cot_db_summary(db_src)

    print("[3/6] Sanitizing CoT export manifest...")
    raw_manifest = base.parse_json(manifest_src.read_text(encoding="utf-8"), "manifest", 1)
    clean_manifest = sanitize_cot_manifest(raw_manifest, train_stats, val_stats, redaction_counts, dropped_counts)

    print(f"[4/6] Assembling manifests & README at {release_dir} ...")
    base.write_manifest(release_dir / "manifests/cot-manifest.json", clean_manifest)
    base.write_manifest(release_dir / "manifests/db-state-summary.json", db_summary)

    readme_path = release_dir / "README.md"
    if not (args.keep_readme and readme_path.exists()):
        readme_text = render_readme(
            repo_id=args.repo_id,
            train_stats=train_stats,
            val_stats=val_stats,
            manifest=clean_manifest,
            db_summary=db_summary,
        )
        readme_path.write_text(readme_text, encoding="utf-8")

    print("[5/6] Writing manifests/SHA256SUMS.txt ...")
    base.write_checksums(release_dir, CHECKSUM_FILES)

    print("[6/6] Running final strict release verification & security scan...")
    summary = scan_release_cot(
        release_dir, review_path=args.privacy_review, secrets=secrets, allow_pii_in_corpus=args.allow_pii_in_corpus,
    )
    print(
        json.dumps(
            {
                "releaseDir": str(release_dir),
                "trainSamples": summary["train"]["lines"],
                "trainHumanSize": format_size(summary["train"]["bytes"]),
                "valSamples": summary["val"]["lines"],
                "valHumanSize": format_size(summary["val"]["bytes"]),
                "passedUniqueAttempts": db_summary["cot"]["passedUniqueAttempts"],
                "droppedSamplesByReason": dropped_counts,
                "redactionsApplied": redaction_counts,
                "piiHitsIgnored": summary["pii_hits_ignored"],
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


def cmd_upload(args: argparse.Namespace) -> int:
    release_dir = Path(args.release_dir).absolute()
    repo_id = args.repo_id.strip()
    if "/" not in repo_id or len(repo_id.split("/")) != 2:
        base.fail("upload", "invalid_repository_id")

    secrets = base.configured_secrets(args)
    for key in ("repo_id", "license", "chinese_name", "description", "commit_message", "revision"):
        base.scan_string(str(getattr(args, key, "")), "upload", 1, "$", set(), secrets)

    summary = scan_release_cot(
        release_dir, review_path=args.privacy_review, secrets=secrets, allow_pii_in_corpus=args.allow_pii_in_corpus,
    )
    files = [release_dir / rel for rel in RELEASE_FILES]
    total_bytes = sum(p.stat().st_size for p in files)

    print("=== ModelScope CoT Upload Plan ===")
    print(f"  Repo ID     : {repo_id}")
    print(f"  Visibility  : {args.visibility}")
    print(f"  License     : {args.license}")
    print(f"  Samples     : train={summary['train']['lines']:,}, val={summary['val']['lines']:,}")
    print(f"  Files ({len(files)}, total {format_size(total_bytes)}):")
    for p in files:
        print(f"    - {p.relative_to(release_dir).as_posix()} ({format_size(p.stat().st_size)})")

    if args.dry_run:
        print("[dry-run] Validation passed. No network requests were made.")
        return 0

    token = args.token or os.environ.get("MODELSCOPE_API_TOKEN")
    from modelscope.hub.api import HubApi
    from modelscope.hub.errors import AlreadyExistsError

    api = HubApi()
    if token:
        api.login(token)
    if args.create and api.repo_exists(repo_id=repo_id, repo_type="dataset"):
        args.create = False

    base.upload_snapshot(api, AlreadyExistsError, args, release_dir, repo_id, RELEASE_FILES)
    print("Upload complete.")
    return 0


def build_parser() -> argparse.ArgumentParser:
    return base.release_parser(
        title="standalone Weimingzi CoT dataset",
        kind="CoT",
        release_dir=DEFAULT_RELEASE_DIR,
        sources=DEFAULT_SOURCES,
        prepare=cmd_prepare,
        upload=cmd_upload,
        repo_id="chosenecho/weimingzi-cot",
        allow_corpus_review=True,
        chinese_name="pi-posttrain-loop 未明子脱稿思考链（CoT）数据集",
        description="Multi-turn Chinese philosophy/social-theory CoT SFT dataset with inline <think> reasoning and generalized tool declarations, formatted for ms-swift.",
        commit_message="Upload Weimingzi CoT dataset (train.jsonl + val.jsonl + manifests + db-state-summary)",
    )


def main() -> int:
    return base.standalone_main(build_parser(), "cot")


if __name__ == "__main__":
    sys.exit(main())
