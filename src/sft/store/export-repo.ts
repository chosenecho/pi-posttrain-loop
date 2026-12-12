import type { DatabaseSync } from "node:sqlite";
import { createMergedExportPolicy, projectRunSamples, type ExportRunCandidate } from "../export-policy.js";
import type { CorpusRepository } from "./corpus-repo.js";
import type { RunRepository } from "./run-repo.js";
import { formatSamplesJsonl, type ExportOptions, type MergedExportOptions, type MergedExportResult } from "./schema-sql.js";

/** Database candidate loading only; training decisions and projections live in export-policy. */
export class ExportRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly corpus: CorpusRepository,
    private readonly runs: RunRepository,
  ) {}

  exportRunSamples(runId: number, options: ExportOptions = {}) {
    const rows = this.runs.queryResultTurns(runId);
    const toolStepsByAttempt = this.runs.queryAttemptToolStepsMap(rows.map((row) => Number(row.attempt_id)));
    return projectRunSamples(rows, toolStepsByAttempt, options);
  }

  exportRunJsonl(runId: number, options: ExportOptions = {}): string {
    return formatSamplesJsonl(this.exportRunSamples(runId, options));
  }

  queryCandidateRuns(options: MergedExportOptions): ExportRunCandidate[] {
    type RunRow = { id: number; kind: string; status: string; import_key: string | null; config_json: string; export_policy_json: string };
    const rows = options.allFormal
      ? this.db.prepare("SELECT id, kind, status, import_key, config_json, export_policy_json FROM runs WHERE kind = 'answer_judge' ORDER BY id").all() as RunRow[]
      : [...new Set(options.runIds ?? [])].flatMap((id) => {
          if (!Number.isSafeInteger(id) || id < 1) throw new Error(`无效的 run_id：${id}`);
          const row = this.db.prepare("SELECT id, kind, status, import_key, config_json, export_policy_json FROM runs WHERE id = ?").get(id) as RunRow | undefined;
          return row ? [row] : [];
        });
    return rows.map((row) => ({ id: Number(row.id), kind: row.kind, status: row.status, importKey: row.import_key, config: JSON.parse(row.config_json) as Record<string, unknown>, exportPolicy: JSON.parse(row.export_policy_json) as Record<string, unknown> }));
  }

  exportMergedDataset(options: MergedExportOptions): MergedExportResult {
    const policy = createMergedExportPolicy(options);
    const candidateRunIds = policy.selectRunIds(this.queryCandidateRuns(options));
    if (candidateRunIds.length === 0) return {
      train: [], val: [], includedRunIds: [], countsByRunId: {}, turnCountDistribution: {},
      duplicateQuestionsResolved: 0, materialCount: 0, trainMaterialCount: 0, valMaterialCount: 0,
    };
    const rows = this.runs.queryResultTurns(candidateRunIds, options);
    return policy.project({
      rows,
      toolStepsByAttempt: this.runs.queryAttemptToolStepsMap(rows.map((row) => Number(row.attempt_id))),
      materialVideoKeys: this.corpus.getMaterialVideoKeyMap(),
    });
  }
}
