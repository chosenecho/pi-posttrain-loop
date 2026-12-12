# Workflows

All workflows follow the orthogonal pattern: `npm run <ingest|cpt|sft|cot|dpo|eval> -- <weimingzi|textbook> <action>` (plus `npm run status`).

All TypeScript pipelines operate over pure SQLite boundaries (pre-ingested materials/books/sources in their respective DBs).

## Local verification and recovery

Install with `npm ci` and `python -m pip install -r requirements-dev.txt`. Run `npm run check`, then `npm run test:properties` for longer randomized sequences. Set `PROPERTY_SEED` to the printed integer for replay. `npm run test:mutations` checks isolated faulty copies. All three use synthetic data or local mocks.

Run `npm run bench:snapshot` once **before** a change. It refuses to overwrite an existing baseline. Use `npm run bench:snapshot -- --verify`, `npm run bench:size`, `npm run bench -- --full`, and `npm run bench:offline`. Only compare matching runtimes and input hashes. See the [offline results](pdr/production-efficiency-results.md) for assumptions.

For a manifest produced by the shared publication writer, use `npm run verify:publication -- <manifest-path>` before consumption. It verifies local files against a trusted manifest. On failure stop consumption and restore the previous complete set in its original location. Back up a live WAL database through SQLite backup, close writers, verify integrity and foreign keys, and rehearse recovery on a separate copy. Retain any newer committed results for reconciliation.

### Request accounting

Set `PPL_METER=1` for an authorized run to append one private JSONL per command under `output/usage/`. Status stays read-only. Request numbers are local to that file. Logical call, attempt and round connect retries, tool turns and continuations. Numeric `ref` links SFT to run, material or turn, and call. For Eval it identifies plan, batch or evaluation run and target. DPO records the run and the ordered prompt or sample identifiers. Textbook uses the book position and chapter indices for this invocation. No key, URL, prompt, answer, reasoning, or tool output belongs in the ledger.

To test this locally after snapshotting, run `npm run bench:experiments`. It writes a simulated SFT ledger and SIM price table. This PowerShell example uses actual wall time from that experiment.

```powershell
$run = Get-Content -Raw output/bench/experiments.json | ConvertFrom-Json
npm run bench:usage -- output/bench/fixture.jsonl --accepted 10 --elapsed-ms $run.fixture.ms --pricing output/bench/rates.json
```

Pass one or more distinct logs from the same batch, the number of unique qualifying outputs and actual elapsed wall time. Specify rates per million tokens by model hash for input, output, cacheRead and cacheWrite, with currency and version. Omit pricing for a request and token report. Keep logs separate when rates differ by provider or period. Unknown usage or missing price makes total estimated cost null. Reject files with gaps or a write warning. An interrupted file can lose a suffix even when its lines parse, so reconcile with the task store and provider before drawing billing conclusions. Aggregate service time includes overlapping calls. Business rejection and parse failure need task outcomes.

Use `npm run bench:selection` for the in-memory preselection comparison and `npm run bench -- --replay-only` for isolated CLI and SFT replay. Both stay offline.

## DPO on weimingzi

The DPO database is populated separately by `scripts/weimingzi/seed-dpo-db.ts`. Run `npm run dpo -- weimingzi status` to inspect it. The remaining actions are `sample`, `judge`, `review` and `export`. Sampling and judging can incur fees. Judging normally starts fresh. Resume with `--judge-run <id>` and the original sampling scope. Add `--reuse-pairs` to skip compatible completed votes. The screening snapshot must match the original model, scope, assets, threshold and samples. Legacy judge runs without that snapshot require a new run even without `--reuse-pairs`. A changed pair policy may cause new calls. A model alias that changed remotely cannot be detected from its name. Use an immutable model ID and a new run when the backend changes. When overriding a DPO API root, explicitly provide credentials for that root. An environment fallback can only follow its own normalized API root. Review and export can pin the judge run with `--judge-run <id>`.

## 0. Global Read-Only Status
```bash
npm run status
npm run status -- --json
```

## 0.5 Independent Corpus Ingest (`ingest`)

### `weimingzi` (`chosenecho/weimingzi_archive` polished releases -> `data/weimingzi-corpus.sqlite`)
```bash
# 1. 拉取 Release、校验 SHA256SUMS.txt 与 MANIFEST.json 并安全解压到 data/releases/<tag>/
npm run ingest -- weimingzi fetch

# 2. 只读试算聚类与去重统计（不写入任何 SQLite）
npm run ingest -- weimingzi plan --manifest output/ingest-plan.json

# 3. 写入独立中立的语料底库 data/weimingzi-corpus.sqlite（不属于 sft / eval / cot）
npm run ingest -- weimingzi run

# 4. 轻量规则分类标注（仅更新 doc_kind / usable / exclude_reason，不删原文、不复制正文）
npm run ingest -- weimingzi clean --dry-run --report output/weimingzi-clean-report.md
npm run ingest -- weimingzi clean --report output/weimingzi-clean-report.md

# 5. 只读查看语料底库与清洗状态
npm run ingest -- weimingzi status
```

## 1. SFT Synthesis (`sft`)

### `weimingzi` (`data/weimingzi-sft-cot.sqlite`)
```bash
# 0. 从 weimingzi-corpus.sqlite 按 lecture 全量灌入 SFT 库（weimingzi_archive r4+ 多 P 沿 ## Pxx 按 2 万字打包）
npx tsx scripts/weimingzi/seed-sft-db.ts --dry-run
npx tsx scripts/weimingzi/seed-sft-db.ts

npm run sft -- weimingzi status
npm run sft -- weimingzi questions --profile medium --limit 10
npm run sft -- weimingzi dialogue --profile medium --only-unjudged --concurrency 10
npm run sft -- weimingzi export --out output/train.jsonl
```

### `textbook` (`data/textbook.sqlite`)

Prepare `data/textbook/textbook-corpus.sqlite` with `scripts/textbook/import-corpus.ts` and make the matching OCR archive available locally. The archive root must contain `books/`. Repeat `--book-id` to select multiple books or omit it to seed the full corpus.

```bash
node --import tsx scripts/textbook/seed-sft-db.ts --ocr-root /path/to/ocr-archive --book-id 1
npm run sft -- textbook questions --profile medium --limit 10
npm run sft -- textbook dialogue --profile medium --only-unjudged
npm run sft -- textbook status
npm run sft -- textbook export --out output/textbook-train.jsonl
```

## 2. Blind CoT Backfill (`cot`)

### `weimingzi` (`data/weimingzi-sft-cot.sqlite`)
```bash
npm run cot -- weimingzi status
npm run cot -- weimingzi pilot --review-md output/cot-pilot-review.md
npm run cot -- weimingzi full --concurrency 10
npm run cot -- weimingzi review
npm run cot -- weimingzi export --out output/cot-train.jsonl
```

## 3. Isolated Evaluation (`eval`)

### `weimingzi` (`data/weimingzi-eval.sqlite`)
```bash
# 0. 从 weimingzi-corpus.sqlite 按 lecture 全量灌入评测库（weimingzi_archive r4+ 多 P 沿 ## Pxx 按 2 万字打包）
npx tsx scripts/weimingzi/seed-eval-db.ts --dry-run
npx tsx scripts/weimingzi/seed-eval-db.ts

npm run eval -- weimingzi build --limit 10 --max-probes 4 --concurrency 6
npm run eval -- weimingzi calibrate --bare-model <bare> --grader-model <grader> --concurrency 6
npm run eval -- weimingzi freeze --suite eval-v1
npm run eval -- weimingzi evaluate --suite eval-v1 --candidate model-v1 --out output/eval/model-v1.md
npm run eval -- weimingzi compare --suites eval-v1 --baseline base --target model-v1 --out output/eval/compare.md
npm run eval -- weimingzi inspect --sample 10 --out output/eval/inspect.md
npm run eval -- weimingzi suites
```

## 4. Continued Pretraining (`cpt`, `ms-swift` PT ready)

### `weimingzi` (`data/weimingzi-cpt.sqlite`)
```bash
# 0. 从 weimingzi-corpus.sqlite 按 lecture 全量灌入 CPT 库（weimingzi_archive r4+ 多 P 沿 ## Pxx 按 2 万字打包）
npx tsx scripts/weimingzi/seed-cpt-db.ts --dry-run
npx tsx scripts/weimingzi/seed-cpt-db.ts

# 1. 查看 CPT 库进度（只读）
npm run cpt -- weimingzi status

# 2. 价值分层（规则初筛 + LLM 分层，支持 --stratified 覆盖含 >=25K 超长篇在内的 6 个长度档）
npm run cpt -- weimingzi tier --stratified --limit 50 --concurrency 10

# 3. 多视角生产：v0_source（零成本规则精洗） / v1_essay（书面精炼） / v2_notes（Tier-A 概念笔记）
npm run cpt -- weimingzi rewrite --view v0_source --tier A,B
npm run cpt -- weimingzi rewrite --view v1_essay --tier A,B --stratified --limit 50 --concurrency 6 --review-md output/cpt/pilot-v1.md
npm run cpt -- weimingzi rewrite --view v2_notes --tier A --stratified --limit 25 --concurrency 6 --review-md output/cpt/pilot-v2.md

# 4. 跨篇主题综述（仅基于库内已通过的 Tier-A v2_notes，自动避开 heldout 簇）
npm run cpt -- weimingzi synthesize --dry-run
npm run cpt -- weimingzi synthesize --limit 20 --concurrency 4 --review-md output/cpt/reviews/pilot-v3.md

# 5. 导出人工盲审 Markdown 报告
npm run cpt -- weimingzi review --view v1_essay,v2_notes --limit 20 --out output/cpt/reviews/pilot-review.md

# 6. 按 cluster_id 确定性留出 5% heldout 并导出 ms-swift PT JSONL + manifest
npm run cpt -- weimingzi export --out output/cpt/exports/weimingzi-domain.train.jsonl --heldout-out output/cpt/exports/weimingzi-heldout.jsonl --shuffle

# 7. 混入开源通用回放语料 + 13-gram 去污染 + 生成 ms-swift 训练包（支持 HF 流式或 --replay-source 本地分片）
python scripts/cpt/mix_replay_corpus.py --domain output/cpt/exports/weimingzi-domain.train.jsonl --heldout output/cpt/exports/weimingzi-heldout.jsonl --domain-ratio 0.25 --cpt-db data/weimingzi-cpt.sqlite
```
