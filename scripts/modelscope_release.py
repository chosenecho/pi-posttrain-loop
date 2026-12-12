"""ModelScope release CLI, file packaging and SDK transport shared by dataset exporters."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tempfile
from decimal import Decimal
from pathlib import Path
from typing import AbstractSet, Any, Iterable, Iterator

CACHE_NAME = ".ms_upload_cache"


COT_EVAL_FILES = (
    "README.md",
    "data/cot_sft/train.jsonl",
    "data/cot_sft/val.jsonl",
    "data/eval/adv-main-v1.jsonl",
    "data/eval/trap-main-v1.jsonl",
    "manifests/cot-sft-manifest.json",
    "manifests/adv-main-v1.manifest.json",
    "manifests/trap-main-v1.manifest.json",
    "manifests/SHA256SUMS.txt",
)
REVIEWABLE = frozenset({"email", "cn_mobile", "cn_id"})
ABS_PATH_LEAK_RE = re.compile(
    r"(?:\b[A-Za-z]:[\\/]|/(?:Users|home)/|\\\\[A-Za-z0-9_.-]+\\)", re.IGNORECASE
)
SECRET_PATTERNS = (
    ("private_key", re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----")),
    ("credential", re.compile(
        r"\b(?:sk-(?:proj-|ant-api\d{2}-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}"
        r"|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|LTAI[A-Za-z0-9]{12,}"
        r"|AIza[A-Za-z0-9_-]{30,}|hf_[A-Za-z0-9]{25,}|xox[baprs]-[A-Za-z0-9-]{20,})\b")),
    ("credential", re.compile(r"\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b")),
    ("credential", re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://[^\s/@:]+:[^\s/@]+@")),
    ("credential", re.compile(
        r"(?i)(?:api[_-]?key|access[_-]?token|secret|passw[o]rd|authorization)\s*[\"']?\s*[:=]\s*"
        r"[\"']?(?:Bearer\s+)?[A-Za-z0-9_+./=-]{12,}")),
)
EMAIL_RE = re.compile(r"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![A-Za-z0-9])")
MOBILE_RE = re.compile(r"(?<![A-Za-z0-9])(?:\+86[ -]?)?1[3-9]\d{9}(?![A-Za-z0-9])")
ID_RE = re.compile(r"(?<![A-Za-z0-9])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx](?![A-Za-z0-9])")
PUBLIC_FIELDS = frozenset({
    "messages", "role", "content", "difficulty", "expectedBehavior", "itemKey", "persona", "probeType",
    "rubrics", "videoKey", "outSha256", "valSha256", "sha256", "sourceFiles", "train", "validation",
    "packagedPath", "description", "source", "path", "metadata", "model", "baseUrl", "apiKey", "email",
})


class ReleaseValidationError(ValueError):
    """A diagnostic containing only trusted labels, never source values or host paths."""


def fail(label: str, category: str, line: int = 1, field: str = "$") -> None:
    raise ReleaseValidationError(f"{label}: line={line} field={field} type={category}")


def is_link(path: Path) -> bool:
    info = path.lstat()
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & 0x400)


def check_path_components(path: Path) -> None:
    """Check lexical components before resolve() can hide links or junctions."""
    absolute = path.absolute()
    for component in reversed((absolute, *absolute.parents)):
        if component.exists() or component.is_symlink():
            if is_link(component):
                fail("release", "linked_path")


def configured_secrets(args: argparse.Namespace) -> tuple[str, ...]:
    names = ("LLM_API_KEY", "REASONING_API_KEY", "REASONING_JUDGE_API_KEY", "EVAL_LLM_API_KEY",
             "CANDIDATE_LLM_API_KEY", "MODELSCOPE_API_TOKEN")
    values = [os.environ.get(name, "") for name in names]
    values.append(getattr(args, "token", None) or "")
    return tuple(value.strip() for value in values
                 if value.strip() and value.strip() not in {"EMPTY", "replace-with-your-key"})


def value_fingerprint(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


# Keep the existing external approval scope limited to CoT and evaluation files.
def load_reviews(review_path: str | None, root: Path) -> set[tuple[str, int, str, str, str]]:
    if not review_path:
        return set()
    path = Path(review_path)
    try:
        check_path_components(path)
        if path.resolve().is_relative_to(root.resolve()):
            fail("review", "review_must_be_outside_release")
        obj = parse_json(path.read_text(encoding="utf-8"), "review")
        if not isinstance(obj, dict) or set(obj) != {"version", "approvals"} or obj["version"] != 1:
            fail("review", "invalid_format")
        if not isinstance(obj["approvals"], list):
            fail("review", "invalid_format")
        result = set()
        for item in obj["approvals"]:
            if not isinstance(item, dict) or set(item) != {"file", "line", "field", "category", "sha256", "reason"}:
                fail("review", "invalid_approval")
            if (item["file"] not in COT_EVAL_FILES or type(item["line"]) is not int or item["line"] < 1
                    or not isinstance(item["field"], str) or not item["field"].startswith("$")
                    or item["category"] not in REVIEWABLE
                    or not isinstance(item["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", item["sha256"])
                    or not isinstance(item["reason"], str) or len(item["reason"].strip()) < 8):
                fail("review", "invalid_approval")
            result.add((item["file"], item["line"], item["field"], item["category"], item["sha256"]))
        return result
    except ReleaseValidationError:
        raise
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        fail("review", "invalid_format")


def valid_cn_id(value: str) -> bool:
    import datetime
    try:
        datetime.datetime.strptime(value[6:14], "%Y%m%d")
    except ValueError:
        return False
    weights = (7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2)
    return "10X98765432"[sum(int(n) * w for n, w in zip(value[:17], weights)) % 11] == value[-1].upper()


def scan_string(value: str, label: str, line: int, field: str, reviews: set,
                secrets: Iterable[str], *, paths: bool = True) -> None:
    categories = {category for category, pattern in SECRET_PATTERNS if pattern.search(value)}
    if any(secret in value for secret in secrets):
        categories.add("configured_secret")
    if paths and ABS_PATH_LEAK_RE.search(value):
        categories.add("absolute_path")
    if EMAIL_RE.search(value):
        categories.add("email")
    if MOBILE_RE.search(value):
        categories.add("cn_mobile")
    if any(valid_cn_id(m.group()) for m in ID_RE.finditer(value)):
        categories.add("cn_id")
    for category in sorted(categories):
        approval = (label, line, field, category, value_fingerprint(value))
        if category not in REVIEWABLE or approval not in reviews:
            fail(label, category, line, field)


def scan_value(value: Any, label: str, line: int, field: str, reviews: set,
               secrets: Iterable[str], *, paths: bool = True, depth: int = 0) -> None:
    if depth > 64:
        fail(label, "nesting_limit", line)
    if isinstance(value, str):
        scan_string(value, label, line, field, reviews, secrets, paths=paths)
    elif isinstance(value, int) and not isinstance(value, bool):
        scan_string(str(value), label, line, field, reviews, secrets, paths=paths)
    elif isinstance(value, float) and value.is_integer():
        # JSON integer-valued literals are parsed exactly below. This branch also
        # covers finite integral floats passed by in-process callers.
        scan_string(str(int(value)), label, line, field, reviews, secrets, paths=paths)
    elif isinstance(value, list):
        for index, child in enumerate(value):
            scan_value(child, label, line, f"{field}[{index}]", reviews, secrets, paths=paths, depth=depth + 1)
    elif isinstance(value, dict):
        for index, (key, child) in enumerate(value.items()):
            # Scan keys too, but never echo arbitrary keys in diagnostic field paths.
            scan_string(key, label, line, f"{field}[key:{index}]", reviews, secrets, paths=paths)
            if (re.fullmatch(r"(?i)(?:.*api.?key|access.?token|refresh.?token|token|(?:client.?)?secret|passw[o]rd|authorization|cookie)", key)
                    and child is not None and not isinstance(child, bool)):
                present = (bool(child.strip()) and child.strip() not in {"EMPTY", "replace-with-your-key"}
                           if isinstance(child, str) else isinstance(child, (int, float)) or bool(child))
                if present:
                    fail(label, "credential_field", line, f"{field}[value:{index}]")
            safe_key = key if key in PUBLIC_FIELDS else "key:" + value_fingerprint(key)[:12]
            scan_value(child, label, line, f"{field}.{safe_key}", reviews, secrets, paths=paths, depth=depth + 1)


def parse_json(text: str, label: str, line: int = 1) -> Any:
    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                fail(label, "duplicate_json_key", line)
            result[key] = value
        return result
    def exact_number(raw):
        # Preserve numeric identities written as 110...010.0 or 1.10...e17;
        # decoding through binary float first would lose their check digit.
        number = Decimal(raw)
        if number == number.to_integral_value():
            if number and number.adjusted() >= 1024:
                fail(label, "number_limit", line)
            return int(number)
        return float(raw)
    try:
        return json.loads(text, object_pairs_hook=unique_object, parse_float=exact_number)
    except ReleaseValidationError:
        raise
    except (ValueError, RecursionError):
        fail(label, "invalid_json", line)


def read_json(path: Path, label: str) -> dict[str, Any]:
    try:
        value = parse_json(path.read_text(encoding="utf-8"), label)
        if not isinstance(value, dict):
            fail(label, "invalid_json_object")
        return value
    except ReleaseValidationError:
        raise
    except (OSError, ValueError, RecursionError):
        fail(label, "invalid_json")


def dataset_rows(path: Path, label: str, required: AbstractSet[str],
                 allowed: AbstractSet[str]) -> Iterator[tuple[int, str, dict[str, Any]]]:
    if not path.is_file():
        fail(label, "missing_file")
    with path.open("r", encoding="utf-8") as fh:
        for line, raw in enumerate(fh, 1):
            text = raw.strip()
            if not text:
                fail(label, "empty_line", line)
            row = parse_json(text, label, line)
            if not isinstance(row, dict):
                fail(label, "non_object_row", line)
            if not required <= row.keys() <= allowed:
                fail(label, "unexpected_schema_keys", line)
            yield line, text, row


def verify_dataset_checksums(root: Path, files: Iterable[str], *, allow_blank_lines: bool) -> None:
    label = "manifests/SHA256SUMS.txt"
    text = (root / label).read_text(encoding="utf-8")
    recorded = {}
    lines = text.splitlines() if allow_blank_lines else text.strip().splitlines()
    for number, line in enumerate(lines, 1):
        if allow_blank_lines and not line.strip():
            continue
        digest, sep, rel = line.partition("  ")
        if not sep:
            fail(label, "invalid_checksum_line", number if allow_blank_lines else 1)
        recorded[rel] = digest
    if recorded != {rel: sha256_file(root / rel) for rel in files}:
        fail(label, "checksum_mismatch")


def scan_dataset_files(root: Path, files: Iterable[Path], reviews: set, secrets: Iterable[str], *,
                       allow_pii_in_corpus: bool, object_manifests: bool) -> tuple[int, list[dict]]:
    """Keep a bounded sample of approved corpus hits. Metadata always gets a strict scan."""
    hits = 0
    examples = []
    for path in files:
        label = path.relative_to(root).as_posix()
        if path.suffix == ".json":
            obj = read_json(path, label) if object_manifests else parse_json(path.read_text(encoding="utf-8"), label)
            scan_value(obj, label, 1, "$", reviews, secrets)
        elif path.suffix == ".jsonl":
            with path.open("r", encoding="utf-8") as fh:
                for line, raw in enumerate(fh, 1):
                    obj = parse_json(raw if object_manifests else raw.strip(), label, line)
                    try:
                        scan_value(obj, label, line, "$", reviews, secrets)
                    except ReleaseValidationError as exc:
                        msg = str(exc)
                        if not allow_pii_in_corpus or not any(f"type={cat}" in msg for cat in REVIEWABLE):
                            raise
                        hits += 1
                        if len(examples) < 10:
                            examples.append({"label": label, "line": line, "detail": msg})
        else:
            for line, text in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
                scan_string(text, label, line, "$", reviews, secrets)
    return hits, examples


def standalone_main(parser: argparse.ArgumentParser, name: str) -> int:
    args = parser.parse_args()
    try:
        return args.func(args)
    except ReleaseValidationError as exc:
        print(str(exc), file=sys.stderr)
    except Exception as exc:
        print(f"publish_{name}: error={type(exc).__name__}: {exc}", file=sys.stderr)
    return 1


def release_parser(
    *, title: str, kind: str, release_dir: Path, sources: dict[str, Path],
    prepare, upload, chinese_name: str, description: str, commit_message: str,
    repo_id: str = "", allow_corpus_review: bool = False,
) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=f"Prepare and publish {title} to ModelScope.")
    label = f"{kind} " if kind else ""

    def privacy_options(command):
        help_text = ("External JSON v1 approvals for reviewable PII hits" if allow_corpus_review else
                     "External JSON v1 approvals: file/line/field/category/sha256/reason; PII only")
        command.add_argument("--privacy-review", help=help_text)
        if allow_corpus_review:
            command.add_argument("--allow-pii-in-corpus", action="store_true",
                                 help="Allow public-transcript PII hits after review")

    subparsers = parser.add_subparsers(dest="command", required=True)

    p_prep = subparsers.add_parser("prepare", help=f"Validate and assemble local ModelScope {label}release folder")
    p_prep.add_argument("--release-dir", default=str(release_dir))
    repo_help = "Target namespace/dataset-name for README" if repo_id else "Optional namespace/dataset-name to embed in README examples"
    p_prep.add_argument("--repo-id", default=repo_id, help=repo_help)
    p_prep.add_argument("--keep-readme", action="store_true", help="Do not overwrite an existing README.md")
    privacy_options(p_prep)
    for name, path in sources.items():
        p_prep.add_argument("--" + name.replace("_", "-"), default=str(path))
    p_prep.set_defaults(func=prepare)

    p_up = subparsers.add_parser("upload", help=f"Create (optional) and upload {label}release folder to ModelScope")
    p_up.add_argument("--repo-id", required=True, help="Target dataset ID: <namespace>/<dataset-name>")
    p_up.add_argument("--release-dir", default=str(release_dir))
    p_up.add_argument("--visibility", choices=["public", "private"], default="public")
    p_up.add_argument("--license", default="Other", help="ModelScope license identifier (default: Other)")
    p_up.add_argument("--chinese-name", default=chinese_name)
    p_up.add_argument("--description", default=description)
    p_up.add_argument("--create", action="store_true", help="Create the ModelScope dataset repo if it does not exist")
    p_up.add_argument("--revision", default="master")
    p_up.add_argument("--commit-message", default=commit_message)
    p_up.add_argument("--token", default=None, help="ModelScope Access Token (prefer MODELSCOPE_API_TOKEN env var)")
    p_up.add_argument("--dry-run", action="store_true", help="Verify package and print upload plan without network calls")
    privacy_options(p_up)
    p_up.set_defaults(func=upload)
    return parser


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def dataset_size(num_bytes: int) -> str:
    value = float(num_bytes)
    for unit in ("B", "KB", "MB", "GB"):
        if value < 1024 or unit == "GB":
            return f"{value:.2f} {unit}" if unit != "B" else f"{int(value)} B"
        value /= 1024.0
    return f"{num_bytes} B"


def percentile(sorted_values: list[int], p: float) -> int:
    if not sorted_values:
        return 0
    idx = min(len(sorted_values) - 1, int((p / 100.0) * len(sorted_values)))
    return sorted_values[idx]


def upload_snapshot(api, already_exists, args, release_dir: Path, repo_id: str, files) -> None:
    with tempfile.TemporaryDirectory(prefix="ms_dataset_upload_") as tmpdir:
        snapshot = Path(tmpdir)
        for rel in files:
            dest = snapshot / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(release_dir / rel, dest)

        upload_folder(api, already_exists, args, repo_id, str(snapshot))


def upload_folder(api, already_exists, args, repo_id: str, folder: str | Path) -> None:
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
        except already_exists:
            pass

    api.upload_folder(
        repo_id=repo_id,
        repo_type="dataset",
        folder_path=folder,
        commit_message=args.commit_message,
        revision=args.revision,
        ignore_patterns=[CACHE_NAME, CACHE_NAME + "/*", CACHE_NAME + "/**"],
    )


def write_manifest(path: Path, payload: dict) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def write_checksums(root: Path, files: tuple[str, ...]) -> None:
    lines = (f"{sha256_file(root / rel)}  {rel}\n" for rel in files)
    (root / "manifests/SHA256SUMS.txt").write_text("".join(lines), encoding="utf-8")
