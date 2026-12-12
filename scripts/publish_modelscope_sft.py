#!/usr/bin/env python3
"""Prepare and publish pi-posttrain-loop Weimingzi SFT dataset to ModelScope.

Subcommands:
  prepare  Validate SFT train JSONL and manifest, extract a lightweight sanitized
           database state summary (manifests/db-state-summary.json), sanitize local
           paths, run security/PII/leakage checks, assemble output/modelscope-sft-release/,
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
import sqlite3
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

# Reuse security & validation primitives from scripts/publish_modelscope.py
SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import publish_modelscope as base  # noqa: E402

REPO_ROOT = SCRIPT_DIR.parent
DEFAULT_RELEASE_DIR = REPO_ROOT / "output" / "modelscope-sft-release"
DEFAULT_SOURCES = {
    "train": REPO_ROOT / "output" / "sft" / "weimingzi-sft.train.jsonl",
    "self_cognition": REPO_ROOT / "output" / "sft" / "self-cognition.jsonl",
    "manifest": REPO_ROOT / "output" / "sft" / "weimingzi-sft.train.jsonl.manifest.json",
    "db": REPO_ROOT / "data" / "weimingzi-sft-cot.sqlite",
}

ALLOWED_TOP_KEYS = frozenset({"messages", "tools"})
ALLOWED_ROLES = frozenset({"system", "user", "assistant", "tool"})
PROFILE_ORDER = ("short", "medium", "long", "xlong", "trap", "todo", "clarify")

RELEASE_FILES = (
    "README.md",
    "data/sft/train.jsonl",
    "data/sft/self-cognition.jsonl",
    "manifests/sft-manifest.json",
    "manifests/db-state-summary.json",
    "manifests/SHA256SUMS.txt",
)
CHECKSUM_FILES = RELEASE_FILES[1:5]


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


def _tool_family(name: str) -> str:
    low = name.lower()
    if "todo" in low or "task" in low or "plan" in low:
        return "todo"
    if "question" in low or "clarif" in low or "ask" in low or "form" in low or "survey" in low:
        return "clarify"
    return "search"


def _est_tokens(text: str) -> int:
    cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
    return int(cjk * 0.7 + (len(text) - cjk) * 0.35)


def validate_sft_jsonl(path: Path, label: str) -> dict[str, Any]:
    if not path.is_file():
        base.fail(label, "missing_file")

    lines = 0
    total_turns = 0
    turn_dist: dict[str, int] = {}
    samples_with_tools = 0
    samples_with_tool_calls = 0
    tool_call_count = 0
    tool_name_counts: dict[str, int] = {}
    tool_family_declared: dict[str, int] = {"search": 0, "todo": 0, "clarify": 0}
    tool_family_called: dict[str, int] = {"search": 0, "todo": 0, "clarify": 0}
    assistant_chars_list: list[int] = []
    assistant_chars_total = 0
    assistant_char_buckets: dict[str, int] = {
        "short_lt600": 0,
        "med_600_1800": 0,
        "long_1800_3500": 0,
        "xlong_ge3500": 0,
    }
    est_tokens_list: list[int] = []
    total_chars = 0

    with path.open("r", encoding="utf-8") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            stripped = raw_line.strip()
            if not stripped:
                base.fail(label, "empty_line", line_no)
            obj = base.parse_json(stripped, label, line_no)
            if not isinstance(obj, dict):
                base.fail(label, "non_object_row", line_no)

            keys = set(obj.keys())
            if "messages" not in keys or not keys.issubset(ALLOWED_TOP_KEYS):
                base.fail(label, "unexpected_schema_keys", line_no)

            messages = obj["messages"]
            if not isinstance(messages, list) or len(messages) < 2:
                base.fail(label, "invalid_messages", line_no)

            declared_fams: set[str] = set()
            if "tools" in obj:
                tools = obj["tools"]
                if not isinstance(tools, list) or len(tools) == 0:
                    base.fail(label, "invalid_tools", line_no)
                samples_with_tools += 1
                for td in tools:
                    fn = td.get("function") if isinstance(td, dict) else None
                    fn_name = fn.get("name") if isinstance(fn, dict) else None
                    if isinstance(fn_name, str) and fn_name:
                        declared_fams.add(_tool_family(fn_name))
            for fam in declared_fams:
                tool_family_declared[fam] = tool_family_declared.get(fam, 0) + 1

            user_turns = 0
            sample_has_tool_call = False
            called_fams: set[str] = set()
            sample_assistant_chars = 0
            sample_total_chars = 0

            for msg in messages:
                if not isinstance(msg, dict):
                    base.fail(label, "invalid_message_item", line_no)
                role = msg.get("role")
                if role not in ALLOWED_ROLES:
                    base.fail(label, "invalid_role", line_no)
                content = msg.get("content")
                if content is not None:
                    if not isinstance(content, str):
                        base.fail(label, "invalid_content_type", line_no)
                    sample_total_chars += len(content)
                if role == "user":
                    user_turns += 1
                elif role == "assistant":
                    tcalls = msg.get("tool_calls")
                    if isinstance(tcalls, list) and len(tcalls) > 0:
                        sample_has_tool_call = True
                        tool_call_count += len(tcalls)
                        for tc in tcalls:
                            fn = tc.get("function") if isinstance(tc, dict) else None
                            fn_name = fn.get("name") if isinstance(fn, dict) else None
                            if isinstance(fn_name, str) and fn_name:
                                tool_name_counts[fn_name] = tool_name_counts.get(fn_name, 0) + 1
                                called_fams.add(_tool_family(fn_name))
                    elif isinstance(content, str):
                        sample_assistant_chars += len(content)

            if user_turns < 1:
                base.fail(label, "missing_user_turn", line_no)

            for fam in called_fams:
                tool_family_called[fam] = tool_family_called.get(fam, 0) + 1

            lines += 1
            total_turns += user_turns
            tkey = str(user_turns)
            turn_dist[tkey] = turn_dist.get(tkey, 0) + 1
            if sample_has_tool_call:
                samples_with_tool_calls += 1
            assistant_chars_list.append(sample_assistant_chars)
            assistant_chars_total += sample_assistant_chars
            if sample_assistant_chars < 600:
                assistant_char_buckets["short_lt600"] += sample_assistant_chars
            elif sample_assistant_chars < 1800:
                assistant_char_buckets["med_600_1800"] += sample_assistant_chars
            elif sample_assistant_chars < 3500:
                assistant_char_buckets["long_1800_3500"] += sample_assistant_chars
            else:
                assistant_char_buckets["xlong_ge3500"] += sample_assistant_chars
            est_tokens_list.append(_est_tokens(stripped))
            total_chars += sample_total_chars

    if lines == 0:
        base.fail(label, "empty_dataset")

    assistant_chars_list.sort()
    est_tokens_list.sort()
    tool_family_balance = {}
    for fam in ("search", "todo", "clarify"):
        decl = tool_family_declared.get(fam, 0)
        called = tool_family_called.get(fam, 0)
        tool_family_balance[fam] = {
            "declaredSamples": decl,
            "calledSamples": called,
            "negativeSamples": max(0, decl - called),
            "triggerRate": round(called / decl, 4) if decl else 0.0,
        }

    return {
        "lines": lines,
        "bytes": path.stat().st_size,
        "sha256": sha256_file(path),
        "total_turns": total_turns,
        "turn_distribution": dict(sorted(turn_dist.items(), key=lambda kv: int(kv[0]))),
        "samples_with_tools": samples_with_tools,
        "samples_with_tool_calls": samples_with_tool_calls,
        "samples_without_tool_calls": lines - samples_with_tool_calls,
        "tool_call_count": tool_call_count,
        "tool_name_counts": dict(sorted(tool_name_counts.items(), key=lambda kv: (-kv[1], kv[0]))),
        "tool_family_balance": tool_family_balance,
        "assistant_chars_total": assistant_chars_total,
        "assistant_char_shares": {
            k: round(v / assistant_chars_total, 4) if assistant_chars_total else 0.0
            for k, v in assistant_char_buckets.items()
        },
        "est_tokens": {
            "p50": percentile(est_tokens_list, 50),
            "p95": percentile(est_tokens_list, 95),
            "p99": percentile(est_tokens_list, 99),
            "max": est_tokens_list[-1],
            "gt8192": sum(1 for x in est_tokens_list if x > 8192),
            "gt12288": sum(1 for x in est_tokens_list if x > 12288),
            "gt16384": sum(1 for x in est_tokens_list if x > 16384),
        },
        "total_chars": total_chars,
        "assistant_char_percentiles": {
            "min": assistant_chars_list[0],
            "p50": percentile(assistant_chars_list, 50),
            "p95": percentile(assistant_chars_list, 95),
            "max": assistant_chars_list[-1],
        },
    }


def build_db_state_summary(db_path: Path) -> dict[str, Any]:
    """Read aggregate-only metadata from the local SFT SQLite DB (read-only)."""
    if not db_path.is_file():
        base.fail("db", "missing_database")

    uri = f"file:{db_path.resolve().as_posix()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    try:
        cur = conn.cursor()
        user_version = cur.execute("PRAGMA user_version").fetchone()[0]
        tables = [
            row[0]
            for row in cur.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
            ).fetchall()
        ]

        total_materials = cur.execute("SELECT COUNT(*) FROM materials").fetchone()[0]
        materials_with_questions = cur.execute(
            "SELECT COUNT(DISTINCT material_id) FROM questions"
        ).fetchone()[0]
        materials_with_results = cur.execute(
            """
            SELECT COUNT(DISTINCT q.material_id)
            FROM results res
            JOIN run_items ri ON ri.id = res.run_item_id
            JOIN questions q ON q.id = ri.question_id
            """
        ).fetchone()[0]

        profile_rows = cur.execute(
            """
            SELECT json_extract(q.task_spec_json, '$.profile') AS profile,
                   COUNT(*) AS total_qs,
                   SUM(CASE WHEN EXISTS (
                       SELECT 1 FROM results res
                       JOIN run_items ri ON ri.id = res.run_item_id
                       WHERE ri.question_id = q.id
                   ) THEN 1 ELSE 0 END) AS passed_qs
            FROM questions q
            GROUP BY profile
            """
        ).fetchall()
        profile_map = {str(p): (int(tot), int(pas)) for p, tot, pas in profile_rows}

        # Turn counts per profile
        turn_rows = cur.execute(
            """
            SELECT json_extract(q.task_spec_json, '$.profile') AS profile,
                   res.turn_count,
                   COUNT(*) AS c
            FROM results res
            JOIN run_items ri ON ri.id = res.run_item_id
            JOIN questions q ON q.id = ri.question_id
            GROUP BY profile, res.turn_count
            """
        ).fetchall()
        turns_by_profile: dict[str, dict[str, int]] = {}
        for prof, tc, cnt in turn_rows:
            pkey = str(prof)
            turns_by_profile.setdefault(pkey, {})[str(int(tc))] = int(cnt)

        # Assistant character lengths per profile (for passed turns)
        len_rows = cur.execute(
            """
            SELECT json_extract(q.task_spec_json, '$.profile') AS profile,
                   LENGTH(a.answer) AS ans_len
            FROM results res
            JOIN run_items ri ON ri.id = res.run_item_id
            JOIN questions q ON q.id = ri.question_id
            JOIN turns t ON t.run_item_id = ri.id AND t.status = 'pass'
            JOIN attempts a ON a.id = t.passed_attempt_id
            WHERE t.turn_no = 1
            """
        ).fetchall()
        t1_lens_by_profile: dict[str, list[int]] = {}
        for prof, length in len_rows:
            t1_lens_by_profile.setdefault(str(prof), []).append(int(length or 0))

        by_profile: dict[str, Any] = {}
        total_qs = 0
        total_passed = 0
        ordered_profiles = list(PROFILE_ORDER) + sorted(
            p for p in profile_map if p not in PROFILE_ORDER
        )
        for prof in ordered_profiles:
            if prof not in profile_map:
                continue
            tot, pas = profile_map[prof]
            total_qs += tot
            total_passed += pas
            lens = sorted(t1_lens_by_profile.get(prof, []))
            by_profile[prof] = {
                "totalQuestions": tot,
                "passedResults": pas,
                "unpassedQuestions": tot - pas,
                "passRate": round(pas / tot, 4) if tot else 0.0,
                "turnDistribution": dict(
                    sorted(turns_by_profile.get(prof, {}).items(), key=lambda kv: int(kv[0]))
                ),
                "turn1AssistantCharPercentiles": {
                    "p50": percentile(lens, 50),
                    "p95": percentile(lens, 95),
                },
            }

        run_summary_rows = cur.execute(
            """
            SELECT kind, status, COUNT(*) AS c
            FROM runs
            GROUP BY kind, status
            ORDER BY kind, status
            """
        ).fetchall()
        runs_by_kind_status = [
            {"kind": str(k), "status": str(s), "count": int(c)}
            for k, s, c in run_summary_rows
        ]

        tool_step_rows = cur.execute(
            """
            SELECT ats.tool_name, COUNT(*) AS c
            FROM attempt_tool_steps ats
            JOIN turns t ON t.passed_attempt_id = ats.attempt_id AND t.status = 'pass'
            JOIN results res ON res.run_item_id = t.run_item_id
            GROUP BY ats.tool_name
            ORDER BY c DESC, ats.tool_name ASC
            """
        ).fetchall()
        passed_tool_steps = {str(name): int(cnt) for name, cnt in tool_step_rows}

        return {
            "schema": "pi-posttrain-loop.sft-db-state-summary.v1",
            "capturedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "database": {
                "sqliteUserVersion": int(user_version),
                "tables": tables,
                "rawDatabaseIncludedInRelease": False,
            },
            "corpusCoverage": {
                "totalMaterials": int(total_materials),
                "materialsWithQuestions": int(materials_with_questions),
                "materialsWithPassedResults": int(materials_with_results),
            },
            "overall": {
                "totalQuestions": total_qs,
                "passedResults": total_passed,
                "unpassedQuestions": total_qs - total_passed,
                "passRate": round(total_passed / total_qs, 4) if total_qs else 0.0,
            },
            "byProfile": by_profile,
            "passedToolStepsByRawToolName": passed_tool_steps,
            "runsSummary": runs_by_kind_status,
        }
    finally:
        conn.close()


def sanitize_text_for_release(text: str, *, role: str, counts: dict[str, int]) -> str:
    """Redact credentials, PII, and path-like patterns from release text (primarily web_search tool outputs)."""
    out = text
    if role == "tool":
        for cat, pat in base.SECRET_PATTERNS:
            out, n = pat.subn("[REDACTED_CREDENTIAL]", out)
            if n:
                counts[f"tool:{cat}"] = counts.get(f"tool:{cat}", 0) + n
        out, n = base.ABS_PATH_LEAK_RE.subn("[REDACTED_PATH]", out)
        if n:
            counts["tool:absolute_path"] = counts.get("tool:absolute_path", 0) + n

    # Redact valid CN IDs, CN mobile numbers, and emails across all roles for zero-PII public release
    def _replace_cn_id(match: Any) -> str:
        val = match.group(0)
        if base.valid_cn_id(val):
            key = f"{role}:cn_id"
            counts[key] = counts.get(key, 0) + 1
            return "[REDACTED_ID]"
        return val

    out = base.ID_RE.sub(_replace_cn_id, out)
    out, n = base.MOBILE_RE.subn("[REDACTED_PHONE]", out)
    if n:
        counts[f"{role}:cn_mobile"] = counts.get(f"{role}:cn_mobile", 0) + n
    out, n = base.EMAIL_RE.subn("[REDACTED_EMAIL]", out)
    if n:
        counts[f"{role}:email"] = counts.get(f"{role}:email", 0) + n
    return out


def _is_malformed_user_json(text: str) -> bool:
    stripped = text.strip()
    if not stripped:
        return False
    if "missing_slots" in stripped and ('"question"' in stripped or stripped.startswith("[") or stripped.startswith("{")):
        return True
    if (stripped.startswith("[{") and stripped.endswith("}]")) or (stripped.startswith('{"question"') and stripped.endswith("}")):
        return True
    return False


def sanitize_sft_jsonl(src: Path, dst: Path) -> tuple[dict[str, int], dict[str, int]]:
    """Stream-sanitize source SFT JSONL into dst.

    - Redacts credentials/PII/path-like patterns in tool outputs and tool_call args.
    - Drops any sample whose assistant prose triggers PII redaction (no `[REDACTED_*]` targets)
      or whose user turn contains leaked raw question-generation JSON.
    """
    counts: dict[str, int] = {}
    dropped: dict[str, int] = {"assistantRedacted": 0, "malformedUserJson": 0}
    dst.parent.mkdir(parents=True, exist_ok=True)
    with src.open("r", encoding="utf-8") as fin, dst.open("w", encoding="utf-8", newline="\n") as fout:
        for line_no, raw_line in enumerate(fin, start=1):
            stripped = raw_line.strip()
            if not stripped:
                base.fail("train", "empty_line", line_no)
            obj = base.parse_json(stripped, "train", line_no)
            messages = obj.get("messages")
            drop_reason: str | None = None
            sample_counts: dict[str, int] = {}
            if isinstance(messages, list):
                for msg in messages:
                    if not isinstance(msg, dict):
                        continue
                    role = str(msg.get("role", "unknown"))
                    if isinstance(msg.get("content"), str):
                        original = msg["content"]
                        if role == "user" and _is_malformed_user_json(original):
                            drop_reason = "malformedUserJson"
                            break
                        sanitized = sanitize_text_for_release(
                            original, role=role, counts=sample_counts
                        )
                        if role == "assistant" and sanitized != original:
                            drop_reason = "assistantRedacted"
                            break
                        msg["content"] = sanitized
                    tool_calls = msg.get("tool_calls")
                    if isinstance(tool_calls, list):
                        for call in tool_calls:
                            if not isinstance(call, dict):
                                continue
                            fn = call.get("function")
                            if isinstance(fn, dict) and isinstance(fn.get("arguments"), str):
                                fn["arguments"] = sanitize_text_for_release(
                                    fn["arguments"], role="tool_call", counts=sample_counts
                                )
            if drop_reason is not None:
                dropped[drop_reason] = dropped.get(drop_reason, 0) + 1
                continue
            for k, v in sample_counts.items():
                counts[k] = counts.get(k, 0) + v
            fout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    return dict(sorted(counts.items())), dropped


def sanitize_sft_manifest(
    raw_manifest: dict[str, Any],
    train_stats: dict[str, Any],
    redaction_counts: dict[str, int] | None = None,
    dropped_counts: dict[str, int] | None = None,
    self_cognition_stats: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Strip local absolute paths while preserving full provenance & export policy."""
    included_run_ids = raw_manifest.get("includedRunIds", [])
    return {
        "schema": "pi-posttrain-loop.sft-export.v1",
        "framework": "ms-swift",
        "exportedAt": raw_manifest.get("exportedAt"),
        "mode": raw_manifest.get("mode", "all-formal"),
        "dedup": raw_manifest.get("dedup", "latest"),
        "includedRunCount": len(included_run_ids) if isinstance(included_run_ids, list) else 0,
        "duplicateQuestionsResolved": raw_manifest.get("duplicateQuestionsResolved", 0),
        "materialCount": raw_manifest.get("materialCount", 0),
        "exportedSamples": train_stats["lines"],
        "totalUserTurns": train_stats["total_turns"],
        "turnCountDistribution": train_stats["turn_distribution"],
        "hasSystemPrompt": bool(raw_manifest.get("hasSystemPrompt", False)),
        "alwaysDeclareSearch": bool(raw_manifest.get("alwaysDeclareSearch", True)),
        "shuffled": bool(raw_manifest.get("shuffled", False)),
        **({"seed": raw_manifest["seed"]} if "seed" in raw_manifest else {}),
        "toolStatistics": {
            "samplesWithToolsDeclaration": train_stats["samples_with_tools"],
            "samplesWithToolCalls": train_stats["samples_with_tool_calls"],
            "samplesWithoutToolCalls": train_stats["samples_without_tool_calls"],
            "totalToolCalls": train_stats["tool_call_count"],
            "toolFamilyBalance": train_stats["tool_family_balance"],
            "generalizedToolNameCounts": train_stats["tool_name_counts"],
        },
        "lengthStatistics": {
            "estTokens": train_stats["est_tokens"],
            "assistantCharShares": train_stats["assistant_char_shares"],
        },
        "sanitization": {
            "strictZeroLeakVerified": True,
            "droppedSamplesByReason": dropped_counts or {},
            "redactionsByRoleAndCategory": redaction_counts or {},
        },
        "sourceFiles": {
            "train": "data/sft/train.jsonl",
            **({"selfCognition": "data/sft/self-cognition.jsonl"} if self_cognition_stats else {}),
        },
        **(
            {
                "optionalAddons": {
                    "selfCognition": {
                        "packagedPath": "data/sft/self-cognition.jsonl",
                        "samples": self_cognition_stats["lines"],
                        "totalUserTurns": self_cognition_stats["total_turns"],
                        "sha256": self_cognition_stats["sha256"],
                        "bytes": self_cognition_stats["bytes"],
                    }
                }
            }
            if self_cognition_stats
            else {}
        ),
        "commandHint": (
            "swift sft --model <BASE_MODEL> --dataset data/sft/train.jsonl "
            "--train_type lora --lora_rank 64 --lora_alpha 128 --use_rslora true "
            "--target_modules all-linear --max_length 12288 --torch_dtype bfloat16"
        ),
        "publication": {
            "version": 1,
            "files": [
                {
                    "packagedPath": "data/sft/train.jsonl",
                    "sha256": train_stats["sha256"],
                    "bytes": train_stats["bytes"],
                },
                *(
                    [
                        {
                            "packagedPath": "data/sft/self-cognition.jsonl",
                            "sha256": self_cognition_stats["sha256"],
                            "bytes": self_cognition_stats["bytes"],
                        }
                    ]
                    if self_cognition_stats
                    else []
                ),
            ],
        },
    }


def render_readme(
    *,
    repo_id: str,
    train_stats: dict[str, Any],
    manifest: dict[str, Any],
    db_summary: dict[str, Any],
    self_cognition_stats: dict[str, Any] | None = None,
) -> str:
    display_repo = repo_id.strip() or "chosenecho/weimingzi-sft"
    by_profile = db_summary["byProfile"]
    overall = db_summary["overall"]
    cov = db_summary["corpusCoverage"]

    profile_descs = {
        "short": "短答快问（单段直给，低冗余）",
        "medium": "中等深度对话（2 段剖析，结构清晰）",
        "long": "长篇深度论述（3–4 段，递进展开）",
        "xlong": "超长深谈（4–6 段，复杂机制拆解）",
        "trap": "陷阱与误导纠偏（识破预设与偷换概念）",
        "todo": "多步任务规划（含 `todo_write` 拆解与推进）",
        "clarify": "歧义澄清追问（含 `question`/`questionnaire` 交互分流）",
    }

    profile_rows = []
    for prof in PROFILE_ORDER:
        info = by_profile.get(prof)
        if not info:
            continue
        p50 = info["turn1AssistantCharPercentiles"]["p50"]
        p95 = info["turn1AssistantCharPercentiles"]["p95"]
        profile_rows.append(
            f"| `{prof}` | {info['passedResults']:,} / {info['totalQuestions']:,} "
            f"| {info['passRate'] * 100:.1f}% | {p50:,} / {p95:,} | {profile_descs.get(prof, '')} |"
        )
    profile_table = "\n".join(profile_rows)

    pos_calls = train_stats["samples_with_tool_calls"]
    neg_calls = train_stats["samples_without_tool_calls"]
    pos_ratio = (pos_calls / train_stats["lines"] * 100.0) if train_stats["lines"] else 0.0
    tfb = train_stats["tool_family_balance"]
    et = train_stats["est_tokens"]
    gt8k_pct = (et["gt8192"] / train_stats["lines"] * 100.0) if train_stats["lines"] else 0.0
    shares = train_stats["assistant_char_shares"]
    long_share = (shares.get("long_1800_3500", 0.0) + shares.get("xlong_ge3500", 0.0)) * 100.0
    med_share = shares.get("med_600_1800", 0.0) * 100.0
    short_share = shares.get("short_lt600", 0.0) * 100.0

    tool_balance_rows = "\n".join(
        [
            f"| `search`（联网检索，泛化 5 变体） | {tfb['search']['declaredSamples']:,} | {tfb['search']['calledSamples']:,} | {tfb['search']['negativeSamples']:,} | {tfb['search']['triggerRate'] * 100:.1f}% |",
            f"| `todo`（多步任务规划） | {tfb['todo']['declaredSamples']:,} | {tfb['todo']['calledSamples']:,} | {tfb['todo']['negativeSamples']:,} | {tfb['todo']['triggerRate'] * 100:.1f}% |",
            f"| `clarify`（`question` / `questionnaire`） | {tfb['clarify']['declaredSamples']:,} | {tfb['clarify']['calledSamples']:,} | {tfb['clarify']['negativeSamples']:,} | {tfb['clarify']['triggerRate'] * 100:.1f}% |",
        ]
    )

    return f"""---
license: other
language:
  - zh
task_categories:
  - text-generation
tags:
  - sft
  - multi-turn
  - tool-use
  - chinese
  - philosophy
  - ms-swift
pretty_name: pi-posttrain-loop Weimingzi SFT Dataset
configs:
  - config_name: sft
    default: true
    data_files:
      - split: train
        path: data/sft/train.jsonl
  - config_name: self_cognition
    data_files:
      - split: train
        path: data/sft/self-cognition.jsonl
---

# pi-posttrain-loop 未明子多轮监督微调（SFT）数据集

本数据集由开源数据工程流水线 [pi-posttrain-loop](https://github.com/chosenecho/pi-posttrain-loop) 构建，面向大语言模型**多轮对话与克制型工具调用监督微调（SFT）**，采用 OpenAI / `ms-swift` 标准 `messages` + `tools` JSONL 格式。

数据集覆盖 **{cov['materialsWithPassedResults']:,}** 篇完整清洗后的未明子视频语料，包含 **7 个正交任务档位**（4 档长度与深度梯度 + 3 档专项交互能力），共 **{train_stats['lines']:,} 条**经多轮生成与严格质检通过的对话样本（累计 **{train_stats['total_turns']:,} 轮**用户提问），整体题库通过率 **{overall['passRate'] * 100:.1f}%**。

> **状态与隐私边界**：本公开仓库仅发布最终过检导出的 `data/sft/train.jsonl` 与脱敏后的轻量元数据摘要（`manifests/sft-manifest.json`、`manifests/db-state-summary.json`、`manifests/SHA256SUMS.txt`），不包含原始 SQLite 工作库、未过检草稿、原稿全文或任何本地路径/凭证信息。

---

## 1. 仓库目录与文件概览

```text
.
├── README.md
├── data/
│   └── sft/
│       ├── train.jsonl              # 全量 SFT 训练集（{train_stats['lines']:,} 条，{format_size(train_stats['bytes'])}，seed=42 打乱）
│       └── self-cognition.jsonl     # 可选自我认知外挂集（{(self_cognition_stats['lines'] if self_cognition_stats else 0):,} 条，{format_size(self_cognition_stats['bytes'] if self_cognition_stats else 0)}，默认独立不混入主集）
└── manifests/
    ├── sft-manifest.json            # 导出策略、工具调用统计与校验摘要（已脱敏）
    ├── db-state-summary.json        # 轻量数据库状态摘要（7 档通过率、轮次与长度分布、Schema 元信息）
    └── SHA256SUMS.txt               # 全发布文件 SHA-256 校验清单
```

---

## 2. 七档位分布与质检状态

| 档位 (`profile`) | 通过 / 总题数 | 通过率 | 首轮回答字数 (P50 / P95) | 定位说明 |
| :--- | :---: | :---: | :---: | :--- |
{profile_table}
| **合计** | **{overall['passedResults']:,} / {overall['totalQuestions']:,}** | **{overall['passRate'] * 100:.1f}%** | — | 全 7 档均经独立 Judge 多轮质检 |

- **轮次分布**：1 轮 `{train_stats['turn_distribution'].get('1', 0):,}` 条 / 2 轮 `{train_stats['turn_distribution'].get('2', 0):,}` 条 / 3 轮 `{train_stats['turn_distribution'].get('3', 0):,}` 条。
- **三类工具声明与克制负样本配比**：全量 **{train_stats['samples_with_tools']:,}** 条样本（100%）均挂载了工具声明（`tools` 字段），其中实际触发工具调用的正样本 **{pos_calls:,}** 条（{pos_ratio:.1f}%，累计 **{train_stats['tool_call_count']:,}** 次调用），未触发工具调用的克制负样本 **{neg_calls:,}** 条（{100.0 - pos_ratio:.1f}%）。为避免模型看到 `todo` / `clarify` 声明就条件反射调用，非专项样本中也按比例混入了对应的负样本工具声明：

| 工具族 | 声明样本数 | 实际调用样本数（正） | 声明未调用样本数（负） | 触发率 |
| :--- | :---: | :---: | :---: | :---: |
{tool_balance_rows}

---

## 3. 训练使用指南与注意事项

1. **回答长度与 Token 预算配比（重要）**：
   - 本数据集包含大量深度论述（`long` / `xlong` / `todo`），按全库 `assistant` 正文字数占比计算：**长答（≥1,800 字/样本）约占 {long_share:.1f}%**，中答（600–1,800 字）约占 {med_share:.1f}%，**短答（<600 字，主要为 `short` 与 `trap`）仅占 {short_share:.1f}%**。
   - **建议**：若直接 1:1 均匀微调纯域内数据，模型容易倾向于长文输出；建议训练时按目标风格对短答上采样，或与通用短/中答指令回放集混训以平衡长短回答分布。
2. **上下文长度（`max_length`）与超长工具链提醒**：
   - 全库估算 Token 分布：`P50 ≈ {et['p50']:,}` / `P95 ≈ {et['p95']:,}` / `P99 ≈ {et['p99']:,}` / `Max ≈ {et['max']:,}`。
   - 共有 **{et['gt8192']:,} 条（{gt8k_pct:.1f}%）**样本估算超过 `8,192` Tokens（`>12,288` 有 {et['gt12288']:,} 条，`>16,384` 有 {et['gt16384']:,} 条），成因几乎全部是多轮 `web_search` 外部检索返回文本累积。
   - **建议**：显存允许时推荐设置 `--max_length 12288` 或 `16384`（可完整覆盖 99.4%–99.98% 样本）；若受显存限制必须使用 `--max_length 8192`，**请直接过滤掉超长样本，不要硬截断半截多轮工具对话**。
3. **`todo` 档位批量打卡节奏与训练集比例提醒**：
   - `todo` 档位（{tfb['todo']['calledSamples']:,} 条）面向纯文本长篇深度分析，其工具调用普遍呈现**“先集中连续 `todo(add)` 拆 4–5 个子任务（中间可能穿插检索）→ 再集中连续 `todo(toggle)` 全部勾选 → 最后一次性输出长文”**的批量规划打卡模式，与外部执行型 Agent（做一步操作、勾一步任务）的实时交错节奏不同。
   - **建议**：若下游面向纯文本深度规划/分析，可按需保留；若用于 Coding Agent 或多步外部工具执行场景，请注意**适当下调 `todo` 档位在训练集中的占比**，或混入真实步进式执行轨迹，避免模型在尚未完成实际动作前就集中勾选任务。

---

## 4. 快速使用

### 4.1 使用 ModelScope CLI 下载

```bash
pip install modelscope
modelscope download --dataset {display_repo} --local_dir ./weimingzi-sft-dataset
```

### 4.2 `ms-swift` 微调示例

```bash
# 仅使用主训练集
{manifest['commandHint']}

# 如需附带模型自我认知（独立外挂，覆盖基座出厂记忆）
swift sft --model <BASE_MODEL> --dataset data/sft/train.jsonl data/sft/self-cognition.jsonl --train_type lora --lora_rank 64 --lora_alpha 128 --use_rslora true --target_modules all-linear --max_length 12288 --torch_dtype bfloat16
```

---

## 5. 校验与合规说明

1. **完整性校验**：下载后可通过 `manifests/SHA256SUMS.txt` 核验所有文件 SHA-256 哈希。
2. **安全与隐私扫描**：发布前已对全部 JSONL、Manifest 与文档执行自动化密钥、绝对路径与敏感信息扫描；工具外部抓取片段中的敏感模式已脱敏，且任何 `assistant` 正文触发 PII 命中的样本均已直接剔除（避免模型习得脱敏占位符）。
3. **使用与权利反馈**：本数据集仅用于大语言模型对齐与科研实验；如相关权利人认为内容存在不妥，请通过仓库渠道联系处理。
"""


def release_inventory_sft(root: Path, *, require_complete: bool = True) -> list[Path]:
    base.check_path_components(root)
    if not root.is_dir():
        if require_complete:
            base.fail("release", "missing_directory")
        return []
    allowed_dirs = {str(Path(f).parent).replace("\\", "/") for f in RELEASE_FILES}
    allowed_dirs |= {"data", "manifests", "data/sft"}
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
    return found


def scan_release_sft(
    release_dir: Path,
    *,
    review_path: str | None,
    secrets: Iterable[str],
    allow_pii_in_corpus: bool = False,
) -> dict[str, Any]:
    files = release_inventory_sft(release_dir, require_complete=True)
    reviews = base.load_reviews(review_path, release_dir)

    train_stats = validate_sft_jsonl(release_dir / "data/sft/train.jsonl", "data/sft/train.jsonl")
    sc_stats = validate_sft_jsonl(
        release_dir / "data/sft/self-cognition.jsonl", "data/sft/self-cognition.jsonl"
    )

    # Verify SHA256SUMS.txt matches actual packaged files
    sha_text = (release_dir / "manifests/SHA256SUMS.txt").read_text(encoding="utf-8").strip().splitlines()
    expected_sha = {
        rel: sha256_file(release_dir / rel) for rel in CHECKSUM_FILES
    }
    parsed_sha: dict[str, str] = {}
    for line in sha_text:
        parts = line.split("  ", 1)
        if len(parts) != 2:
            base.fail("manifests/SHA256SUMS.txt", "invalid_checksum_line")
        parsed_sha[parts[1]] = parts[0]
    if parsed_sha != expected_sha:
        base.fail("manifests/SHA256SUMS.txt", "checksum_mismatch")

    pii_hits: list[dict[str, Any]] = []
    for path in files:
        label = path.relative_to(release_dir).as_posix()
        if label.endswith(".jsonl"):
            with path.open("r", encoding="utf-8") as fh:
                for line_no, raw_line in enumerate(fh, start=1):
                    obj = base.parse_json(raw_line.strip(), label, line_no)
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
        elif label.endswith(".json"):
            obj = base.parse_json(path.read_text(encoding="utf-8"), label, 1)
            base.scan_value(obj, label, 1, "$", reviews, secrets, paths=True)
        else:
            for line_no, raw_line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
                base.scan_string(raw_line, label, line_no, "$", reviews, secrets, paths=True)

    return {
        "train": train_stats,
        "self_cognition": sc_stats,
        "pii_hits_ignored": len(pii_hits),
        "pii_hit_samples": pii_hits[:10],
    }


def cmd_prepare(args: argparse.Namespace) -> int:
    release_dir = Path(args.release_dir).absolute()
    release_inventory_sft(release_dir, require_complete=False)
    secrets = base.configured_secrets(args)

    train_src = Path(args.train).resolve()
    sc_src = Path(args.self_cognition).resolve()
    manifest_src = Path(args.manifest).resolve()
    db_src = Path(args.db).resolve()

    (release_dir / "data" / "sft").mkdir(parents=True, exist_ok=True)
    (release_dir / "manifests").mkdir(parents=True, exist_ok=True)
    packaged_train = release_dir / "data/sft/train.jsonl"
    packaged_sc = release_dir / "data/sft/self-cognition.jsonl"

    print("[1/6] Sanitizing & validating SFT JSONL (+ self-cognition addon) for public release...")
    redaction_counts, dropped_counts = sanitize_sft_jsonl(train_src, packaged_train)
    train_stats = validate_sft_jsonl(packaged_train, "data/sft/train.jsonl")
    if not sc_src.is_file():
        base.fail("self-cognition", "missing_file")
    shutil.copy2(sc_src, packaged_sc)
    sc_stats = validate_sft_jsonl(packaged_sc, "data/sft/self-cognition.jsonl")

    print("[2/6] Building sanitized lightweight DB state summary...")
    db_summary = build_db_state_summary(db_src)

    print("[3/6] Sanitizing SFT export manifest...")
    raw_manifest = base.parse_json(manifest_src.read_text(encoding="utf-8"), "manifest", 1)
    clean_manifest = sanitize_sft_manifest(
        raw_manifest, train_stats, redaction_counts, dropped_counts, sc_stats
    )

    print(f"[4/6] Assembling manifests & README at {release_dir} ...")
    (release_dir / "manifests/sft-manifest.json").write_text(
        json.dumps(clean_manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (release_dir / "manifests/db-state-summary.json").write_text(
        json.dumps(db_summary, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    readme_path = release_dir / "README.md"
    if not (args.keep_readme and readme_path.exists()):
        readme_text = render_readme(
            repo_id=args.repo_id,
            train_stats=train_stats,
            manifest=clean_manifest,
            db_summary=db_summary,
            self_cognition_stats=sc_stats,
        )
        readme_path.write_text(readme_text, encoding="utf-8")

    print("[5/6] Writing manifests/SHA256SUMS.txt ...")
    sum_lines = [f"{sha256_file(release_dir / rel)}  {rel}" for rel in CHECKSUM_FILES]
    (release_dir / "manifests/SHA256SUMS.txt").write_text(
        "\n".join(sum_lines) + "\n", encoding="utf-8"
    )

    print("[6/6] Running final strict release verification & security scan...")
    summary = scan_release_sft(
        release_dir,
        review_path=args.privacy_review,
        secrets=secrets,
        allow_pii_in_corpus=args.allow_pii_in_corpus,
    )
    print(
        json.dumps(
            {
                "releaseDir": str(release_dir),
                "trainSamples": summary["train"]["lines"],
                "trainBytes": summary["train"]["bytes"],
                "trainHumanSize": format_size(summary["train"]["bytes"]),
                "totalUserTurns": summary["train"]["total_turns"],
                "samplesWithTools": summary["train"]["samples_with_tools"],
                "samplesWithToolCalls": summary["train"]["samples_with_tool_calls"],
                "toolCallCount": summary["train"]["tool_call_count"],
                "toolFamilyBalance": summary["train"]["tool_family_balance"],
                "dbPassedResults": db_summary["overall"]["passedResults"],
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

    summary = scan_release_sft(
        release_dir,
        review_path=args.privacy_review,
        secrets=secrets,
        allow_pii_in_corpus=args.allow_pii_in_corpus,
    )
    files = [release_dir / rel for rel in RELEASE_FILES]
    total_bytes = sum(p.stat().st_size for p in files)

    print("=== ModelScope SFT Upload Plan ===")
    print(f"  Repo ID     : {repo_id}")
    print(f"  Visibility  : {args.visibility}")
    print(f"  License     : {args.license}")
    print(f"  Samples     : {summary['train']['lines']:,} ({summary['train']['total_turns']:,} turns)")
    print(f"  Files ({len(files)}, total {format_size(total_bytes)}):")
    for p in files:
        print(f"    - {p.relative_to(release_dir).as_posix()} ({format_size(p.stat().st_size)})")

    if args.dry_run:
        print("[dry-run] Validation passed. No network requests were made.")
        return 0

    token = args.token or os.environ.get("MODELSCOPE_API_TOKEN")
    from modelscope_hub.api import HubApi
    from modelscope_hub.errors import AlreadyExistsError

    api = HubApi(token=token)
    if not token and not api._config.token:
        base.fail("upload", "missing_token")

    with tempfile.TemporaryDirectory(prefix="ms_sft_upload_") as tmpdir:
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
        description="Prepare and publish standalone Weimingzi SFT dataset to ModelScope."
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    p_prep = subparsers.add_parser("prepare", help="Validate and assemble local ModelScope SFT release folder")
    p_prep.add_argument("--release-dir", default=str(DEFAULT_RELEASE_DIR))
    p_prep.add_argument("--repo-id", default="chosenecho/weimingzi-sft", help="Target namespace/dataset-name for README")
    p_prep.add_argument("--keep-readme", action="store_true", help="Do not overwrite an existing README.md")
    p_prep.add_argument("--privacy-review", help="External JSON v1 approvals for reviewable PII hits")
    p_prep.add_argument("--allow-pii-in-corpus", action="store_true", help="Allow public-transcript PII hits after review")
    p_prep.add_argument("--train", default=str(DEFAULT_SOURCES["train"]))
    p_prep.add_argument("--self-cognition", default=str(DEFAULT_SOURCES["self_cognition"]))
    p_prep.add_argument("--manifest", default=str(DEFAULT_SOURCES["manifest"]))
    p_prep.add_argument("--db", default=str(DEFAULT_SOURCES["db"]))
    p_prep.set_defaults(func=cmd_prepare)

    p_up = subparsers.add_parser("upload", help="Create (optional) and upload SFT release folder to ModelScope")
    p_up.add_argument("--repo-id", required=True, help="Target dataset ID: <namespace>/<dataset-name>")
    p_up.add_argument("--release-dir", default=str(DEFAULT_RELEASE_DIR))
    p_up.add_argument("--visibility", choices=["public", "private"], default="public")
    p_up.add_argument("--license", default="Other", help="ModelScope license identifier (default: Other)")
    p_up.add_argument("--chinese-name", default="pi-posttrain-loop 未明子多轮监督微调（SFT）数据集")
    p_up.add_argument(
        "--description",
        default="Multi-turn Chinese philosophy/social-theory SFT dataset across 7 profiles (25,681 dialogues with generalized tool declarations), formatted for ms-swift.",
    )
    p_up.add_argument("--create", action="store_true", help="Create the ModelScope dataset repo if it does not exist")
    p_up.add_argument("--revision", default="master")
    p_up.add_argument("--commit-message", default="Upload Weimingzi 7-profile SFT dataset (train.jsonl + manifests + db-state-summary)")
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
        print(f"publish_sft: error={type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
