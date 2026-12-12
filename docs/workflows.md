# Workflows

All workflows follow the orthogonal pattern: `npm run <ingest|cpt|sft|cot|eval> -- <weimingzi|textbook> <action>` (plus `npm run status`).

All TypeScript pipelines operate over pure SQLite boundaries (pre-ingested materials/books/sources in their respective DBs).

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
