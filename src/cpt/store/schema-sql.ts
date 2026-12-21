export const CPT_SCHEMA_VERSION = "2";

export type CptRunKind = "tier" | "rewrite" | "synthesize" | "judge" | "export";
export type CptRunStatus = "running" | "completed" | "interrupted" | "error";
export type CptTier = "A" | "B" | "drop";
export type CptRewriteView = "v0_source" | "v1_essay" | "v2_notes";
export type CptArtifactStatus = "draft" | "pass" | "revise" | "drop" | "error";
export type CptJudgeVerdict = "pass" | "revise" | "drop";
export type CptCallRole = "tier" | "rewrite" | "synthesize" | "judge";
export type CptCallStatus = "running" | "completed" | "error" | "interrupted";
export type CptExportKind = "domain" | "mixed" | "heldout";

export interface CptMaterialRecord {
  id: number;
  video_id: string;
  video_key: string;
  cluster_id: string;
  source_group: string;
  title: string;
  upload_date: string | null;
  part_count: number;
  content: string;
  sha256: string;
  char_count: number;
  source_path: string | null;
  created_at: string;
}

export interface CptRunRecord {
  id: number;
  kind: CptRunKind;
  status: CptRunStatus;
  config_json: string;
  prompts_json: string;
  skills_json: string;
  owner_token: string | null;
  started_at: string;
  finished_at: string | null;
  error: string | null;
}

export interface CptMaterialTierRecord {
  id: number;
  material_id: number;
  run_id: number;
  tier: CptTier;
  series: string | null;
  topics_json: string;
  reason: string;
  rule_flags_json: string;
  created_at: string;
  updated_at: string;
}

export interface CptRewriteRecord {
  id: number;
  material_id: number;
  run_id: number;
  view: CptRewriteView;
  attempt_no: number;
  status: CptArtifactStatus;
  content: string;
  sha256: string;
  char_count: number;
  rule_checks_json: string;
  judge_verdict: CptJudgeVerdict | null;
  judge_issues_json: string | null;
  judge_feedback: string | null;
  created_at: string;
  updated_at: string;
}

export interface CptSynthesisRecord {
  id: number;
  run_id: number;
  topic_key: string;
  topic_title: string;
  attempt_no: number;
  status: CptArtifactStatus;
  content: string;
  sha256: string;
  char_count: number;
  rule_checks_json: string;
  judge_verdict: CptJudgeVerdict | null;
  judge_issues_json: string | null;
  judge_feedback: string | null;
  created_at: string;
  updated_at: string;
}

export interface CptExportRunRecord {
  id: number;
  run_id: number | null;
  export_kind: CptExportKind;
  output_path: string;
  manifest_path: string | null;
  output_sha256: string;
  record_count: number;
  total_chars: number;
  est_tokens: number;
  filter_policy_json: string;
  stats_json: string;
  created_at: string;
}

export interface CptIntegrityReport {
  foreignKeyViolations: unknown[];
  integrityCheck: string[];
  ok: boolean;
}

export interface CptStatusSummary {
  schemaVersion: string | null;
  totalMaterials: number;
  totalVideos: number;
  totalClusters: number;
  totalChars: number;
  tieredMaterials: number;
  untieredMaterials: number;
  byTier: Record<CptTier, number>;
  rewritesByView: Record<CptRewriteView, { total: number; passed: number }>;
  syntheses: { total: number; passed: number };
  exportRuns: number;
}

/**
 * Isolated CPT Database Schema v2 (9 tables + immutability triggers).
 *
 * Compatible with v1 seeded `weimingzi-cpt.sqlite` (`cpt_meta` + `materials`),
 * adding full CPT production tables without modifying existing seeded rows.
 */
export const CPT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cpt_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id TEXT NOT NULL CHECK(length(trim(video_id)) > 0),
  video_key TEXT NOT NULL CHECK(length(trim(video_key)) > 0),
  cluster_id TEXT NOT NULL CHECK(length(trim(cluster_id)) > 0),
  source_group TEXT NOT NULL CHECK(length(trim(source_group)) > 0),
  title TEXT NOT NULL CHECK(length(trim(title)) > 0),
  upload_date TEXT,
  part_count INTEGER NOT NULL DEFAULT 1 CHECK(part_count >= 1),
  content TEXT NOT NULL CHECK(length(trim(content)) > 0),
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
  char_count INTEGER NOT NULL CHECK(char_count > 0),
  source_path TEXT,
  created_at TEXT NOT NULL CHECK(length(trim(created_at)) > 0),
  UNIQUE(video_id, sha256)
);
CREATE INDEX IF NOT EXISTS idx_cpt_materials_video_key ON materials(video_key);
CREATE INDEX IF NOT EXISTS idx_cpt_materials_cluster_id ON materials(cluster_id);

CREATE TABLE IF NOT EXISTS cpt_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK(kind IN ('tier', 'rewrite', 'synthesize', 'judge', 'export')),
  status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'interrupted', 'error')),
  config_json TEXT NOT NULL CHECK(json_valid(config_json) AND json_type(config_json) = 'object'),
  prompts_json TEXT NOT NULL CHECK(json_valid(prompts_json) AND json_type(prompts_json) = 'object'),
  skills_json TEXT NOT NULL CHECK(json_valid(skills_json) AND json_type(skills_json) = 'array'),
  owner_token TEXT,
  started_at TEXT NOT NULL CHECK(length(trim(started_at)) > 0),
  finished_at TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_cpt_runs_kind_status ON cpt_runs(kind, status);

CREATE TABLE IF NOT EXISTS material_tiers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  material_id INTEGER NOT NULL UNIQUE REFERENCES materials(id),
  run_id INTEGER NOT NULL REFERENCES cpt_runs(id),
  tier TEXT NOT NULL CHECK(tier IN ('A', 'B', 'drop')),
  series TEXT,
  topics_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(topics_json) AND json_type(topics_json) = 'array'),
  reason TEXT NOT NULL CHECK(length(trim(reason)) > 0),
  rule_flags_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(rule_flags_json) AND json_type(rule_flags_json) = 'object'),
  created_at TEXT NOT NULL CHECK(length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK(length(trim(updated_at)) > 0)
);
CREATE INDEX IF NOT EXISTS idx_cpt_material_tiers_tier ON material_tiers(tier);

-- material_tiers caches one decision per material. Downstream reads select one combo here.
CREATE TABLE IF NOT EXISTS tier_choices (
  material_id INTEGER NOT NULL REFERENCES materials(id),
  combo TEXT NOT NULL,
  run_id INTEGER NOT NULL REFERENCES cpt_runs(id),
  decision_json TEXT NOT NULL CHECK(json_valid(decision_json)),
  PRIMARY KEY (material_id, combo)
);

CREATE TABLE IF NOT EXISTS rewrites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  material_id INTEGER NOT NULL REFERENCES materials(id),
  run_id INTEGER NOT NULL REFERENCES cpt_runs(id),
  view TEXT NOT NULL CHECK(view IN ('v0_source', 'v1_essay', 'v2_notes')),
  attempt_no INTEGER NOT NULL DEFAULT 1 CHECK(attempt_no >= 1),
  status TEXT NOT NULL CHECK(status IN ('draft', 'pass', 'revise', 'drop', 'error')),
  content TEXT NOT NULL CHECK(length(trim(content)) > 0),
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
  char_count INTEGER NOT NULL CHECK(char_count > 0),
  rule_checks_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(rule_checks_json) AND json_type(rule_checks_json) = 'object'),
  judge_verdict TEXT CHECK(judge_verdict IS NULL OR judge_verdict IN ('pass', 'revise', 'drop')),
  judge_issues_json TEXT CHECK(judge_issues_json IS NULL OR (json_valid(judge_issues_json) AND json_type(judge_issues_json) = 'array')),
  judge_feedback TEXT,
  created_at TEXT NOT NULL CHECK(length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK(length(trim(updated_at)) > 0),
  UNIQUE(material_id, view, attempt_no),
  CHECK(
    judge_verdict IS NULL OR judge_verdict != 'pass' OR
    (judge_issues_json IS NOT NULL AND json_array_length(judge_issues_json) = 0)
  ),
  CHECK(
    status != 'pass' OR view = 'v0_source' OR (judge_verdict IS NOT NULL AND judge_verdict = 'pass')
  )
);
CREATE INDEX IF NOT EXISTS idx_cpt_rewrites_material_view ON rewrites(material_id, view, status);
CREATE INDEX IF NOT EXISTS idx_cpt_rewrites_status ON rewrites(status, view);

CREATE TABLE IF NOT EXISTS syntheses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES cpt_runs(id),
  topic_key TEXT NOT NULL CHECK(length(trim(topic_key)) > 0),
  topic_title TEXT NOT NULL CHECK(length(trim(topic_title)) > 0),
  attempt_no INTEGER NOT NULL DEFAULT 1 CHECK(attempt_no >= 1),
  status TEXT NOT NULL CHECK(status IN ('draft', 'pass', 'revise', 'drop', 'error')),
  content TEXT NOT NULL CHECK(length(trim(content)) > 0),
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
  char_count INTEGER NOT NULL CHECK(char_count > 0),
  rule_checks_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(rule_checks_json) AND json_type(rule_checks_json) = 'object'),
  judge_verdict TEXT CHECK(judge_verdict IS NULL OR judge_verdict IN ('pass', 'revise', 'drop')),
  judge_issues_json TEXT CHECK(judge_issues_json IS NULL OR (json_valid(judge_issues_json) AND json_type(judge_issues_json) = 'array')),
  judge_feedback TEXT,
  created_at TEXT NOT NULL CHECK(length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK(length(trim(updated_at)) > 0),
  UNIQUE(topic_key, attempt_no),
  CHECK(
    judge_verdict IS NULL OR judge_verdict != 'pass' OR
    (judge_issues_json IS NOT NULL AND json_array_length(judge_issues_json) = 0)
  ),
  CHECK(
    status != 'pass' OR (judge_verdict IS NOT NULL AND judge_verdict = 'pass')
  )
);
CREATE INDEX IF NOT EXISTS idx_cpt_syntheses_status ON syntheses(status, topic_key);

CREATE TABLE IF NOT EXISTS synthesis_sources (
  synthesis_id INTEGER NOT NULL REFERENCES syntheses(id) ON DELETE CASCADE,
  material_id INTEGER NOT NULL REFERENCES materials(id),
  source_order INTEGER NOT NULL CHECK(source_order >= 1),
  PRIMARY KEY (synthesis_id, material_id),
  UNIQUE (synthesis_id, source_order)
);
CREATE INDEX IF NOT EXISTS idx_cpt_synthesis_sources_material ON synthesis_sources(material_id);

CREATE TABLE IF NOT EXISTS model_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES cpt_runs(id),
  material_id INTEGER REFERENCES materials(id),
  rewrite_id INTEGER REFERENCES rewrites(id),
  synthesis_id INTEGER REFERENCES syntheses(id),
  role TEXT NOT NULL CHECK(role IN ('tier', 'rewrite', 'synthesize', 'judge')),
  status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'error', 'interrupted')),
  input_refs_json TEXT NOT NULL CHECK(json_valid(input_refs_json) AND json_type(input_refs_json) = 'object'),
  output_text TEXT,
  error TEXT,
  started_at TEXT NOT NULL CHECK(length(trim(started_at)) > 0),
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cpt_model_calls_run_role ON model_calls(run_id, role);

CREATE TABLE IF NOT EXISTS export_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER REFERENCES cpt_runs(id),
  export_kind TEXT NOT NULL CHECK(export_kind IN ('domain', 'mixed', 'heldout')),
  output_path TEXT NOT NULL CHECK(length(trim(output_path)) > 0),
  manifest_path TEXT,
  output_sha256 TEXT NOT NULL CHECK(length(output_sha256) = 64),
  record_count INTEGER NOT NULL CHECK(record_count >= 0),
  total_chars INTEGER NOT NULL CHECK(total_chars >= 0),
  est_tokens INTEGER NOT NULL CHECK(est_tokens >= 0),
  filter_policy_json TEXT NOT NULL CHECK(json_valid(filter_policy_json) AND json_type(filter_policy_json) = 'object'),
  stats_json TEXT NOT NULL CHECK(json_valid(stats_json) AND json_type(stats_json) = 'object'),
  created_at TEXT NOT NULL CHECK(length(trim(created_at)) > 0)
);
CREATE INDEX IF NOT EXISTS idx_cpt_export_runs_kind ON export_runs(export_kind, created_at);

-- Immutability guards for materials once referenced by CPT artifacts
CREATE TRIGGER IF NOT EXISTS trg_cpt_materials_immutable_update
BEFORE UPDATE ON materials
WHEN EXISTS (SELECT 1 FROM material_tiers WHERE material_id = OLD.id)
  OR EXISTS (SELECT 1 FROM rewrites WHERE material_id = OLD.id)
  OR EXISTS (SELECT 1 FROM synthesis_sources WHERE material_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'cannot modify material referenced by CPT artifacts');
END;

CREATE TRIGGER IF NOT EXISTS trg_cpt_materials_immutable_delete
BEFORE DELETE ON materials
WHEN EXISTS (SELECT 1 FROM material_tiers WHERE material_id = OLD.id)
  OR EXISTS (SELECT 1 FROM rewrites WHERE material_id = OLD.id)
  OR EXISTS (SELECT 1 FROM synthesis_sources WHERE material_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'cannot delete material referenced by CPT artifacts');
END;

-- Immutability guards for passed rewrites and syntheses
CREATE TRIGGER IF NOT EXISTS trg_cpt_rewrites_lock_passed_update
BEFORE UPDATE ON rewrites
WHEN OLD.status = 'pass'
BEGIN
  SELECT RAISE(ABORT, 'passed CPT rewrite is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_cpt_rewrites_lock_passed_delete
BEFORE DELETE ON rewrites
WHEN OLD.status = 'pass'
BEGIN
  SELECT RAISE(ABORT, 'passed CPT rewrite cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS trg_cpt_syntheses_lock_passed_update
BEFORE UPDATE ON syntheses
WHEN OLD.status = 'pass'
BEGIN
  SELECT RAISE(ABORT, 'passed CPT synthesis is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_cpt_syntheses_lock_passed_delete
BEFORE DELETE ON syntheses
WHEN OLD.status = 'pass'
BEGIN
  SELECT RAISE(ABORT, 'passed CPT synthesis cannot be deleted');
END;

-- Append-only guard for export_runs audit log
CREATE TRIGGER IF NOT EXISTS trg_cpt_export_runs_immutable_update
BEFORE UPDATE ON export_runs
BEGIN
  SELECT RAISE(ABORT, 'CPT export_runs audit records are immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_cpt_export_runs_immutable_delete
BEFORE DELETE ON export_runs
BEGIN
  SELECT RAISE(ABORT, 'CPT export_runs audit records cannot be deleted');
END;
`;
