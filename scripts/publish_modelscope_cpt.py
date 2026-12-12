#!/usr/bin/env python3
"""Prepare and publish pi-posttrain-loop CPT dataset to ModelScope.

Subcommands:
  prepare  Validate CPT train/heldout JSONL and manifest, sanitize local paths,
           run security/PII/leakage checks, assemble output/modelscope-cpt-release/,
           and generate README.md (ModelScope Dataset Card) + manifests/SHA256SUMS.txt.
  upload   Re-verify the prepared release folder and upload it to a standalone
           ModelScope dataset repository.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any, Iterable

# Reuse security & validation primitives from scripts/publish_modelscope.py
SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import publish_modelscope as base  # noqa: E402

REPO_ROOT = SCRIPT_DIR.parent
DEFAULT_RELEASE_DIR = REPO_ROOT / "output" / "modelscope-cpt-release"
DEFAULT_SOURCES = {
    "train": REPO_ROOT / "output" / "cpt" / "exports" / "weimingzi-domain.train.jsonl",
    "heldout": REPO_ROOT / "output" / "cpt" / "exports" / "weimingzi-heldout.jsonl",
    "manifest": REPO_ROOT / "output" / "cpt" / "exports" / "weimingzi-domain.train.jsonl.manifest.json",
}

REQUIRED_CPT_KEYS = frozenset(
    {"text", "source", "view", "tier", "video_id", "cluster_id", "est_tokens"}
)
OPTIONAL_CPT_KEYS = frozenset({"segment"})
ALLOWED_CPT_KEYS = REQUIRED_CPT_KEYS | OPTIONAL_CPT_KEYS
ALLOWED_VIEWS = frozenset({"v0_source", "v1_essay", "v2_notes", "v3_synthesis"})

RELEASE_FILES = (
    "README.md",
    "data/cpt/train.jsonl",
    "data/cpt/heldout.jsonl",
    "manifests/cpt-manifest.json",
    "manifests/SHA256SUMS.txt",
)
CHECKSUM_FILES = RELEASE_FILES[1:4]


def format_size(num_bytes: int) -> str:
    value = float(num_bytes)
    for unit in ("B", "KB", "MB", "GB"):
        if value < 1024 or unit == "GB":
            return f"{value:.2f} {unit}" if unit != "B" else f"{int(value)} B"
        value /= 1024.0
    return f"{num_bytes} B"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def percentile(sorted_values: list[int], p: float) -> int:
    if not sorted_values:
        return 0
    idx = min(len(sorted_values) - 1, int((p / 100.0) * len(sorted_values)))
    return sorted_values[idx]


def validate_cpt_jsonl(path: Path, label: str) -> dict[str, Any]:
    if not path.is_file():
        base.fail(label, "missing_file")

    lines = 0
    chars_list: list[int] = []
    tokens_total = 0
    by_view: dict[str, dict[str, int]] = {}
    clusters: set[str] = set()
    text_hashes: set[str] = set()

    with path.open("r", encoding="utf-8") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            stripped = raw_line.strip()
            if not stripped:
                base.fail(label, "empty_line", line_no)
            obj = base.parse_json(stripped, label, line_no)
            if not isinstance(obj, dict):
                base.fail(label, "non_object_row", line_no)

            keys = set(obj.keys())
            if not REQUIRED_CPT_KEYS.issubset(keys) or not keys.issubset(ALLOWED_CPT_KEYS):
                base.fail(label, "unexpected_schema_keys", line_no)

            text = obj["text"]
            if not isinstance(text, str) or not text.strip():
                base.fail(label, "empty_text", line_no)
            view = obj["view"]
            if view not in ALLOWED_VIEWS:
                base.fail(label, "invalid_view", line_no)
            cluster_id = obj["cluster_id"]
            if view == "v3_synthesis":
                if cluster_id is not None and (not isinstance(cluster_id, str) or not cluster_id.strip()):
                    base.fail(label, "invalid_cluster_id", line_no)
            else:
                if not isinstance(cluster_id, str) or not cluster_id.strip():
                    base.fail(label, "invalid_cluster_id", line_no)
            est_tokens = obj["est_tokens"]
            if not isinstance(est_tokens, int) or isinstance(est_tokens, bool) or est_tokens <= 0:
                base.fail(label, "invalid_est_tokens", line_no)

            th = hashlib.sha256(text.encode("utf-8")).hexdigest()
            if th in text_hashes:
                base.fail(label, "duplicate_text", line_no)
            text_hashes.add(th)

            lines += 1
            c_len = len(text)
            chars_list.append(c_len)
            tokens_total += est_tokens
            if cluster_id is not None:
                clusters.add(cluster_id)
            slot = by_view.setdefault(view, {"records": 0, "chars": 0, "estTokens": 0})
            slot["records"] += 1
            slot["chars"] += c_len
            slot["estTokens"] += est_tokens

    if lines == 0:
        base.fail(label, "empty_dataset")

    chars_list.sort()
    return {
        "lines": lines,
        "bytes": path.stat().st_size,
        "sha256": sha256_file(path),
        "chars_total": sum(chars_list),
        "est_tokens_total": tokens_total,
        "clusters": clusters,
        "cluster_count": len(clusters),
        "by_view": by_view,
        "char_percentiles": {
            "min": chars_list[0],
            "p50": percentile(chars_list, 50),
            "p95": percentile(chars_list, 95),
            "max": chars_list[-1],
        },
    }


def sanitize_cpt_manifest(
    raw_manifest: dict[str, Any],
    train_stats: dict[str, Any],
    heldout_stats: dict[str, Any],
) -> dict[str, Any]:
    """Strip local absolute paths while preserving full provenance stats."""
    dataset_format = dict(raw_manifest.get("datasetFormat", {}))
    dataset_format["commandHint"] = (
        "swift pt --model <BASE_MODEL> --dataset data/cpt/train.jsonl "
        "--val_dataset data/cpt/heldout.jsonl "
        "--train_type lora --lora_rank 64 --lora_alpha 128 --use_rslora true "
        "--target_modules all-linear --packing true --max_length 4096 --torch_dtype bfloat16"
    )
    return {
        "schema": raw_manifest.get("schema", "pi-posttrain-loop.cpt-export.v1"),
        "framework": raw_manifest.get("framework", "ms-swift"),
        "datasetFormat": dataset_format,
        "sourceFiles": {
            "train": "data/cpt/train.jsonl",
            "heldout": "data/cpt/heldout.jsonl",
        },
        "filterPolicy": raw_manifest.get("filterPolicy", {}),
        "stats": raw_manifest.get("stats", {}),
        "publication": {
            "version": raw_manifest.get("publication", {}).get("version", 1),
            "files": [
                {
                    "packagedPath": "data/cpt/train.jsonl",
                    "sha256": train_stats["sha256"],
                    "bytes": train_stats["bytes"],
                },
                {
                    "packagedPath": "data/cpt/heldout.jsonl",
                    "sha256": heldout_stats["sha256"],
                    "bytes": heldout_stats["bytes"],
                },
            ],
        },
    }


def render_readme(
    *,
    repo_id: str,
    train_stats: dict[str, Any],
    heldout_stats: dict[str, Any],
    manifest: dict[str, Any],
) -> str:
    display_repo = repo_id.strip() or "<your-namespace>/weimingzi-cpt"
    by_view = train_stats["by_view"]
    fp = manifest.get("filterPolicy", {})

    def view_row(view_key: str, desc: str) -> str:
        item = by_view.get(view_key, {"records": 0, "chars": 0, "estTokens": 0})
        return (
            f"| `{view_key}` | {item['records']:,} | {item['chars']:,} "
            f"| {item['estTokens']:,} | {desc} |"
        )

    return f"""---
license: other
language:
  - zh
task_categories:
  - text-generation
tags:
  - cpt
  - continual-pretraining
  - pretraining
  - chinese
  - philosophy
  - ms-swift
pretty_name: pi-posttrain-loop Weimingzi CPT Dataset
configs:
  - config_name: cpt
    default: true
    data_files:
      - split: train
        path: data/cpt/train.jsonl
      - split: validation
        path: data/cpt/heldout.jsonl
---

# pi-posttrain-loop 持续预训练（CPT）语料集

本数据集由开源数据工程流水线 [pi-posttrain-loop](https://github.com/chosenecho/pi-posttrain-loop) 构建，面向大语言模型**领域持续预训练（Continual Pretraining, CPT）**，直接适配 `ms-swift`（`swift pt`）等主流训练框架。

语料采用**四视角多粒度重构**策略（清洗原稿 `v0_source` + 书面化论述文 `v1_essay` + 结构化概念笔记 `v2_notes` + 跨篇主题综述 `v3_synthesis`），并通过按 `cluster_id` 确定性留出实现**零跨集泄漏**的验证集切分。

> **防泄漏提示**：`data/cpt/heldout.jsonl` 按 `cluster_id` 独立留出（共 {heldout_stats['cluster_count']} 个 cluster，与训练集 0 重叠），**仅用于计算验证集困惑度（PPL）与过拟合监控，请勿混入训练**。

---

## 1. 仓库目录与数据概览

```text
.
├── README.md
├── data/
│   └── cpt/
│       ├── train.jsonl              # CPT 训练集（{train_stats['lines']:,} 条，{format_size(train_stats['bytes'])}）
│       └── heldout.jsonl            # CPT 留出验证集（{heldout_stats['lines']:,} 条，{format_size(heldout_stats['bytes'])}）
└── manifests/
    ├── cpt-manifest.json            # 脱敏后的导出统计、划分策略与推荐训练参数
    └── SHA256SUMS.txt               # 全部文件 SHA-256 校验值
```

| 子集 (`config_name`) | Split | 文件路径 | 样本数 | 独立 Cluster 数 | 总字数 | 估算 Tokens | 体积 |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| `cpt` *(default)* | `train` | `data/cpt/train.jsonl` | {train_stats['lines']:,} | {train_stats['cluster_count']:,} | {train_stats['chars_total']:,} | {train_stats['est_tokens_total']:,} | {format_size(train_stats['bytes'])} |
| `cpt` *(default)* | `validation` | `data/cpt/heldout.jsonl` | {heldout_stats['lines']:,} | {heldout_stats['cluster_count']:,} | {heldout_stats['chars_total']:,} | {heldout_stats['est_tokens_total']:,} | {format_size(heldout_stats['bytes'])} |

---

## 2. 训练集四视角构成

训练集（`data/cpt/train.jsonl`，共 **{train_stats['lines']:,}** 条，已按 `seed = {fp.get('seed', 42)}` 全局打乱）包含以下 4 个互补视角：

| 视角 (`view`) | 记录数 | 总字数 | 估算 Tokens | 说明 |
| :--- | ---: | ---: | ---: | :--- |
{view_row("v0_source", "经规则清洗与分段（单段上限 8,000 字）的原始讲稿")}
{view_row("v1_essay", "去除口语碎句、规范专有术语并经独立 Judge 复核的书面化论述文（Tier A/B）")}
{view_row("v2_notes", "高度蒸馏的结构化概念界定、命题框架与辨析笔记（Tier A）")}
{view_row("v3_synthesis", "跨篇聚合同一哲学/思想主题的深度专题综述（排除任何命中留出集 cluster 的综述）")}

- **单条字符长度分布（训练集）**：最小 {train_stats['char_percentiles']['min']:,} / 中位数 {train_stats['char_percentiles']['p50']:,} / P95 {train_stats['char_percentiles']['p95']:,} / 最大 {train_stats['char_percentiles']['max']:,}
- **JSONL Schema**：每行一条标准 JSON 对象，主训练列为 `text`（附带来源与分桶元信息字段）：

```json
{{
  "text": "# 标题\\n\\n正文内容...",
  "source": "weimingzi",
  "view": "v1_essay",
  "tier": "A",
  "video_id": "BV1dU4y1L7n8",
  "cluster_id": "c_728e64ff6cc8",
  "est_tokens": 6266
}}
```

*(注：`v0_source` 超长讲稿切分记录额外包含 `"segment": "1/N"` 字段。)*

---

## 3. 快速使用方式

### 3.1 使用 ModelScope CLI 下载

```bash
pip install modelscope
modelscope download --dataset {display_repo} --local_dir ./weimingzi-cpt-dataset
```

### 3.2 使用 `MsDataset` 加载

```python
from modelscope.msdatasets import MsDataset

train_ds = MsDataset.load("{display_repo}", subset_name="cpt", split="train")
val_ds = MsDataset.load("{display_repo}", subset_name="cpt", split="validation")
```

### 3.3 配合 `ms-swift` 执行 CPT 参考命令

建议在持续预训练时与高质量中文/通用语料按比例混合（例如 20%–35% 本领域语料 + 65%–80% 通用语料）以缓解灾难性遗忘：

```bash
swift pt \\
  --model <your-base-model> \\
  --dataset ./weimingzi-cpt-dataset/data/cpt/train.jsonl \\
  --val_dataset ./weimingzi-cpt-dataset/data/cpt/heldout.jsonl \\
  --train_type lora \\
  --lora_rank 64 \\
  --lora_alpha 128 \\
  --use_rslora true \\
  --target_modules all-linear \\
  --packing true \\
  --max_length 4096 \\
  --torch_dtype bfloat16
```

---

## 4. 内容来源与权利声明（重要）

1. **原始语料来源**：本数据集基于哔哩哔哩账号「未明子」（UID `23191782`，[主页链接](https://space.bilibili.com/23191782)）公开视频及相关归档文稿清洗、改写与综合构造。元数据中的 `video_id` 仅用于溯源与分区防泄漏校验，**不表示原作者或平台对本数据集的认可或背书**。
2. **原作品权利归属**：原作者对其原创作品依法享有的著作权及相关权利，均由原权利人保留；涉及合作创作、引用及其他第三方素材的权利归相应权利人所有。数据清洗、改写与导出不改变原作品的权利归属。
3. **使用边界与许可说明**：
   - 本仓库对所包含的语料数据**不授予统一商用或再授权许可**，仅面向学术研究、持续预训练数据工程方法复现与实验交流。
   - 任何转载、二次改编、商业使用或超出法定合理使用范围的模型训练行为，请自行遵循原权利人公布的许可及适用法律法规，必要时向原权利人取得授权。
   - 生成本数据集所使用的工具代码与流水线脚本见 [pi-posttrain-loop](https://github.com/chosenecho/pi-posttrain-loop)（代码部分遵循 MIT License）。
4. **权利反馈**：如权利人或相关方认为本数据集中的任何内容涉及侵权或需要调整/下架，请通过 ModelScope 讨论区或关联代码仓库 Issues 联系，我们将及时配合处理。
"""


def release_inventory_cpt(root: Path, *, require_complete: bool = True) -> list[Path]:
    expected = set(RELEASE_FILES)
    found: dict[str, Path] = {}
    if root.exists():
        for dirpath, dirnames, filenames in os.walk(root):
            cur = Path(dirpath)
            dirnames[:] = [d for d in dirnames if d != base.CACHE_NAME]
            for name in filenames:
                if name == base.CACHE_NAME:
                    continue
                p = cur / name
                rel = p.relative_to(root).as_posix()
                if rel not in expected:
                    base.fail(rel, "unexpected_release_file")
                found[rel] = p
    if require_complete:
        for rel in RELEASE_FILES:
            if rel not in found:
                base.fail(rel, "missing_release_file")
    return [found[rel] for rel in RELEASE_FILES if rel in found]


def scan_release_cpt(
    root: Path,
    *,
    review_path: str | None = None,
    secrets: Iterable[str] = (),
    allow_pii_in_corpus: bool = False,
) -> dict[str, Any]:
    """Validate release integrity, checksums, cluster isolation, and security rules."""
    files = release_inventory_cpt(root, require_complete=True)
    reviews = base.load_reviews(review_path, root)

    train_stats = validate_cpt_jsonl(root / "data/cpt/train.jsonl", "data/cpt/train.jsonl")
    heldout_stats = validate_cpt_jsonl(root / "data/cpt/heldout.jsonl", "data/cpt/heldout.jsonl")
    if train_stats["clusters"] & heldout_stats["clusters"]:
        base.fail("data/cpt/heldout.jsonl", "cluster_overlap_leakage")

    # Verify SHA256SUMS.txt
    sums_path = root / "manifests/SHA256SUMS.txt"
    expected_sums = {
        rel: sha256_file(root / rel) for rel in CHECKSUM_FILES
    }
    recorded: dict[str, str] = {}
    for line_no, raw in enumerate(sums_path.read_text(encoding="utf-8").splitlines(), start=1):
        if not raw.strip():
            continue
        parts = raw.split("  ", 1)
        if len(parts) != 2:
            base.fail("manifests/SHA256SUMS.txt", "invalid_checksum_line", line_no)
        digest, rel = parts
        recorded[rel] = digest
    if recorded != expected_sums:
        base.fail("manifests/SHA256SUMS.txt", "checksum_mismatch")

    # Security / path / secret scan
    pii_hits: list[dict[str, Any]] = []
    for path in files:
        label = path.relative_to(root).as_posix()
        if path.suffix == ".json":
            base.scan_value(base.read_json(path, label), label, 1, "$", reviews, secrets)
        elif path.suffix == ".jsonl":
            with path.open("r", encoding="utf-8") as fh:
                for line_no, raw_line in enumerate(fh, start=1):
                    obj = base.parse_json(raw_line, label, line_no)
                    try:
                        base.scan_value(obj, label, line_no, "$", reviews, secrets, paths=True)
                    except base.ReleaseValidationError as exc:
                        msg = str(exc)
                        if allow_pii_in_corpus and any(
                            f"type={cat}" in msg for cat in ("email", "cn_mobile", "cn_id")
                        ):
                            pii_hits.append({"label": label, "line": line_no, "detail": msg})
                        else:
                            raise
        else:
            for line_no, raw_line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
                base.scan_string(raw_line, label, line_no, "$", reviews, secrets, paths=True)

    return {
        "train": train_stats,
        "heldout": heldout_stats,
        "pii_hits_ignored": len(pii_hits),
    }


def cmd_prepare(args: argparse.Namespace) -> int:
    release_dir = Path(args.release_dir).absolute()
    release_inventory_cpt(release_dir, require_complete=False)
    secrets = base.configured_secrets(args)

    train_src = Path(args.train).resolve()
    heldout_src = Path(args.heldout).resolve()
    manifest_src = Path(args.manifest).resolve()

    print("[1/5] Validating CPT source JSONL files...")
    train_stats = validate_cpt_jsonl(train_src, "train")
    heldout_stats = validate_cpt_jsonl(heldout_src, "heldout")
    if train_stats["clusters"] & heldout_stats["clusters"]:
        base.fail("heldout", "cluster_overlap_leakage")

    print("[2/5] Sanitizing manifest...")
    raw_manifest = base.read_json(manifest_src, "manifest")
    clean_manifest = sanitize_cpt_manifest(raw_manifest, train_stats, heldout_stats)

    print(f"[3/5] Assembling release folder at {release_dir} ...")
    (release_dir / "data" / "cpt").mkdir(parents=True, exist_ok=True)
    (release_dir / "manifests").mkdir(parents=True, exist_ok=True)

    shutil.copy2(train_src, release_dir / "data/cpt/train.jsonl")
    shutil.copy2(heldout_src, release_dir / "data/cpt/heldout.jsonl")
    (release_dir / "manifests/cpt-manifest.json").write_text(
        json.dumps(clean_manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    readme_path = release_dir / "README.md"
    if not (args.keep_readme and readme_path.exists()):
        readme_text = render_readme(
            repo_id=args.repo_id,
            train_stats=train_stats,
            heldout_stats=heldout_stats,
            manifest=clean_manifest,
        )
        readme_path.write_text(readme_text, encoding="utf-8")

    print("[4/5] Writing manifests/SHA256SUMS.txt ...")
    sum_lines = [
        f"{sha256_file(release_dir / rel)}  {rel}" for rel in CHECKSUM_FILES
    ]
    (release_dir / "manifests/SHA256SUMS.txt").write_text(
        "\n".join(sum_lines) + "\n", encoding="utf-8"
    )

    print("[5/5] Running final release verification & security scan...")
    summary = scan_release_cpt(
        release_dir,
        review_path=args.privacy_review,
        secrets=secrets,
        allow_pii_in_corpus=args.allow_pii_in_corpus,
    )
    print(
        json.dumps(
            {
                "releaseDir": str(release_dir),
                "trainRecords": summary["train"]["lines"],
                "trainBytes": summary["train"]["bytes"],
                "trainEstTokens": summary["train"]["est_tokens_total"],
                "heldoutRecords": summary["heldout"]["lines"],
                "heldoutBytes": summary["heldout"]["bytes"],
                "heldoutEstTokens": summary["heldout"]["est_tokens_total"],
                "clusterOverlap": 0,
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
        base.fail("upload", "invalid_repo_id")

    secrets = base.configured_secrets(args)
    print(f"[1/2] Verifying release folder {release_dir} ...")
    summary = scan_release_cpt(
        release_dir,
        review_path=args.privacy_review,
        secrets=secrets,
        allow_pii_in_corpus=args.allow_pii_in_corpus,
    )

    if args.dry_run:
        print("[2/2] Dry run enabled — skipping network upload.")
        print(
            json.dumps(
                {
                    "dryRun": True,
                    "repoId": repo_id,
                    "visibility": args.visibility,
                    "create": args.create,
                    "revision": args.revision,
                    "files": list(RELEASE_FILES),
                    "trainRecords": summary["train"]["lines"],
                    "heldoutRecords": summary["heldout"]["lines"],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    from modelscope.hub.api import HubApi
    from modelscope.hub.errors import AlreadyExistsError

    token = args.token or os.environ.get("MODELSCOPE_API_TOKEN") or os.environ.get("MODELSCOPE_TOKEN")
    api = HubApi(token=token)
    if not token and not getattr(api, "_config", None):
        base.fail("upload", "missing_token")

    print(f"[2/2] Uploading to ModelScope dataset repo {repo_id} ...")
    with tempfile.TemporaryDirectory(prefix="ms_cpt_upload_") as tmpdir:
        snapshot = Path(tmpdir)
        for rel in RELEASE_FILES:
            dest = snapshot / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(release_dir / rel, dest)

        if args.create:
            try:
                api.create_repo(
                    repo_id=repo_id,
                    repo_type="dataset",
                    visibility=args.visibility,
                    license=args.license,
                    chinese_name=args.chinese_name,
                    description=args.description,
                )
            except AlreadyExistsError:
                pass

        api.upload_folder(
            repo_id=repo_id,
            repo_type="dataset",
            folder_path=str(snapshot),
            commit_message=args.commit_message,
            revision=args.revision,
            ignore_patterns=[base.CACHE_NAME, base.CACHE_NAME + "/*", base.CACHE_NAME + "/**"],
        )
    print("Upload complete.")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Prepare and publish standalone CPT dataset to ModelScope."
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    p_prep = subparsers.add_parser("prepare", help="Validate and assemble local ModelScope CPT release folder")
    p_prep.add_argument("--release-dir", default=str(DEFAULT_RELEASE_DIR))
    p_prep.add_argument("--repo-id", default="", help="Optional namespace/dataset-name to embed in README examples")
    p_prep.add_argument("--keep-readme", action="store_true", help="Do not overwrite an existing README.md")
    p_prep.add_argument("--privacy-review", help="External JSON v1 approvals for reviewable PII hits")
    p_prep.add_argument("--allow-pii-in-corpus", action="store_true", help="Allow public-transcript PII hits after review")
    p_prep.add_argument("--train", default=str(DEFAULT_SOURCES["train"]))
    p_prep.add_argument("--heldout", default=str(DEFAULT_SOURCES["heldout"]))
    p_prep.add_argument("--manifest", default=str(DEFAULT_SOURCES["manifest"]))
    p_prep.set_defaults(func=cmd_prepare)

    p_up = subparsers.add_parser("upload", help="Create (optional) and upload CPT release folder to ModelScope")
    p_up.add_argument("--repo-id", required=True, help="Target dataset ID: <namespace>/<dataset-name>")
    p_up.add_argument("--release-dir", default=str(DEFAULT_RELEASE_DIR))
    p_up.add_argument("--visibility", choices=["public", "private"], default="public")
    p_up.add_argument("--license", default="Other", help="ModelScope license identifier (default: Other)")
    p_up.add_argument("--chinese-name", default="pi-posttrain-loop 未明子持续预训练（CPT）语料集")
    p_up.add_argument(
        "--description",
        default="Four-view Chinese philosophy/social-theory continual pretraining (CPT) corpus (~28.2M tokens train + 0.6M tokens zero-leakage heldout), formatted for ms-swift.",
    )
    p_up.add_argument("--create", action="store_true", help="Create the ModelScope dataset repo if it does not exist")
    p_up.add_argument("--revision", default="master")
    p_up.add_argument("--commit-message", default="Upload standalone Weimingzi CPT dataset (train + heldout + manifest)")
    p_up.add_argument("--token", default=None, help="ModelScope Access Token (prefer MODELSCOPE_API_TOKEN env var)")
    p_up.add_argument("--dry-run", action="store_true", help="Verify package and print upload plan without network calls")
    p_up.add_argument("--privacy-review", help="External JSON v1 approvals for reviewable PII hits")
    p_up.add_argument("--allow-pii-in-corpus", action="store_true", help="Allow public-transcript PII hits after review")
    p_up.set_defaults(func=cmd_upload)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        return args.func(args)
    except base.ReleaseValidationError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"publish_cpt: error={type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
