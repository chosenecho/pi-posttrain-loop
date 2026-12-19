export const DPO_SCHEMA_VERSION = "weimingzi-dpo-v1";

export const DPO_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dpo_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dpo_prompts (
  id INTEGER PRIMARY KEY,
  source_attempt_id INTEGER NOT NULL UNIQUE,
  source_result_id INTEGER NOT NULL,
  source_run_id INTEGER NOT NULL,
  source_profile TEXT NOT NULL CHECK(length(trim(source_profile)) > 0),
  video_id TEXT NOT NULL CHECK(length(trim(video_id)) > 0),
  video_key TEXT NOT NULL CHECK(length(trim(video_key)) > 0),
  turn_no INTEGER NOT NULL CHECK(turn_no >= 1),
  turn_count INTEGER NOT NULL CHECK(turn_count >= 1),
  history_json TEXT NOT NULL CHECK(json_valid(history_json) AND json_type(history_json) = 'array'),
  question TEXT NOT NULL CHECK(length(trim(question)) > 0),
  material_excerpt TEXT NOT NULL DEFAULT '',
  gold_answer TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL CHECK(length(trim(created_at)) > 0)
);

CREATE INDEX IF NOT EXISTS idx_dpo_prompts_profile ON dpo_prompts(source_profile);
CREATE INDEX IF NOT EXISTS idx_dpo_prompts_video_key ON dpo_prompts(video_key);

CREATE TABLE IF NOT EXISTS dpo_designs (
  id INTEGER PRIMARY KEY,
  job_key TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,
  material_hash TEXT NOT NULL,
  recipe_json TEXT NOT NULL CHECK(json_valid(recipe_json)),
  draft_json TEXT CHECK(json_valid(draft_json) OR draft_json IS NULL),
  opening TEXT,
  followup_json TEXT CHECK(json_valid(followup_json) OR followup_json IS NULL)
);

CREATE TABLE IF NOT EXISTS dpo_question_checks (
  prompt_id INTEGER NOT NULL REFERENCES dpo_prompts(id),
  version TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('pass','drop')),
  reason TEXT NOT NULL,
  PRIMARY KEY(prompt_id, version)
);

CREATE TABLE IF NOT EXISTS dpo_sample_runs (
  id INTEGER PRIMARY KEY,
  candidate_name TEXT NOT NULL CHECK(length(trim(candidate_name)) > 0),
  model_id TEXT NOT NULL CHECK(length(trim(model_id)) > 0),
  endpoint TEXT NOT NULL CHECK(length(trim(endpoint)) > 0),
  system_prompt TEXT,
  temperature REAL NOT NULL,
  top_p REAL,
  max_tokens INTEGER NOT NULL CHECK(max_tokens >= 1),
  samples_per_prompt INTEGER NOT NULL CHECK(samples_per_prompt >= 2),
  status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'interrupted', 'error')),
  started_at TEXT NOT NULL CHECK(length(trim(started_at)) > 0),
  finished_at TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS dpo_samples (
  id INTEGER PRIMARY KEY,
  sample_run_id INTEGER NOT NULL REFERENCES dpo_sample_runs(id),
  prompt_id INTEGER NOT NULL REFERENCES dpo_prompts(id),
  sample_index INTEGER NOT NULL CHECK(sample_index >= 0),
  status TEXT NOT NULL CHECK(status IN ('ok', 'broken', 'error')),
  raw_text TEXT NOT NULL DEFAULT '',
  inline_text TEXT NOT NULL DEFAULT '',
  thinking_text TEXT,
  answer_text TEXT NOT NULL DEFAULT '',
  rule_json TEXT NOT NULL CHECK(json_valid(rule_json) AND json_type(rule_json) = 'object'),
  error TEXT,
  created_at TEXT NOT NULL CHECK(length(trim(created_at)) > 0),
  UNIQUE(sample_run_id, prompt_id, sample_index)
);

CREATE INDEX IF NOT EXISTS idx_dpo_samples_run_prompt ON dpo_samples(sample_run_id, prompt_id);

CREATE TABLE IF NOT EXISTS dpo_judge_runs (
  id INTEGER PRIMARY KEY,
  sample_run_id INTEGER NOT NULL REFERENCES dpo_sample_runs(id),
  judge_model TEXT NOT NULL CHECK(length(trim(judge_model)) > 0),
  config_json TEXT NOT NULL CHECK(json_valid(config_json) AND json_type(config_json) = 'object'),
  prompts_json TEXT NOT NULL CHECK(json_valid(prompts_json) AND json_type(prompts_json) = 'object'),
  skills_json TEXT NOT NULL CHECK(json_valid(skills_json) AND json_type(skills_json) = 'array'),
  status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'interrupted', 'error')),
  started_at TEXT NOT NULL CHECK(length(trim(started_at)) > 0),
  finished_at TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS dpo_screenings (
  id INTEGER PRIMARY KEY,
  judge_run_id INTEGER NOT NULL REFERENCES dpo_judge_runs(id),
  sample_id INTEGER NOT NULL REFERENCES dpo_samples(id),
  prompt_id INTEGER NOT NULL REFERENCES dpo_prompts(id),
  hedging INTEGER NOT NULL CHECK(hedging IN (0, 1)),
  ai_tone INTEGER NOT NULL CHECK(ai_tone IN (0, 1, 2)),
  stance_ok INTEGER NOT NULL CHECK(stance_ok IN (0, 1)),
  hallucinated INTEGER NOT NULL CHECK(hallucinated IN (0, 1)),
  score REAL NOT NULL CHECK(score >= 0 AND score <= 100),
  eligible_chosen INTEGER NOT NULL CHECK(eligible_chosen IN (0, 1)),
  reason TEXT NOT NULL DEFAULT '',
  raw_output TEXT,
  created_at TEXT NOT NULL CHECK(length(trim(created_at)) > 0),
  UNIQUE(judge_run_id, sample_id)
);

CREATE INDEX IF NOT EXISTS idx_dpo_screenings_run_prompt ON dpo_screenings(judge_run_id, prompt_id);

CREATE TABLE IF NOT EXISTS dpo_pairs (
  id INTEGER PRIMARY KEY,
  judge_run_id INTEGER NOT NULL REFERENCES dpo_judge_runs(id),
  prompt_id INTEGER NOT NULL REFERENCES dpo_prompts(id),
  chosen_sample_id INTEGER REFERENCES dpo_samples(id),
  rejected_sample_id INTEGER REFERENCES dpo_samples(id),
  forward_winner TEXT CHECK(forward_winner IS NULL OR forward_winner IN ('A', 'B', 'tie')),
  reverse_winner TEXT CHECK(reverse_winner IS NULL OR reverse_winner IN ('A', 'B', 'tie')),
  consistent INTEGER NOT NULL CHECK(consistent IN (0, 1)),
  margin TEXT NOT NULL CHECK(margin IN ('clear_win', 'slight_win', 'tie', 'inconsistent', 'skipped')),
  decision TEXT NOT NULL CHECK(decision IN ('accept', 'reject')),
  reason TEXT NOT NULL DEFAULT '',
  raw_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(raw_json)),
  created_at TEXT NOT NULL CHECK(length(trim(created_at)) > 0),
  UNIQUE(judge_run_id, prompt_id)
);

CREATE INDEX IF NOT EXISTS idx_dpo_pairs_run_decision ON dpo_pairs(judge_run_id, decision);
`;
