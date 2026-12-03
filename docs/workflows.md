# Workflows

All workflows follow the orthogonal pattern: `npm run <ingest|sft|cot|eval> -- <weimingzi|textbook> <action>` (plus `npm run status`).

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
npm run sft -- weimingzi status
npm run sft -- weimingzi questions --profile medium --limit 10
npm run sft -- weimingzi dialogue --profile medium --only-unjudged --concurrency 10
npm run sft -- weimingzi export --out output/train.jsonl
```

### `textbook` (`data/textbook.sqlite`)
```bash
npm run sft -- textbook status
npm run sft -- textbook run --limit 10 --concurrency 6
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
npm run eval -- weimingzi build --limit 10 --max-probes 4 --concurrency 6
npm run eval -- weimingzi calibrate --bare-model <bare> --grader-model <grader> --concurrency 6
npm run eval -- weimingzi freeze --suite eval-v1
npm run eval -- weimingzi evaluate --suite eval-v1 --candidate model-v1 --out output/eval/model-v1.md
npm run eval -- weimingzi compare --suites eval-v1 --baseline base --target model-v1 --out output/eval/compare.md
npm run eval -- weimingzi inspect --sample 10 --out output/eval/inspect.md
npm run eval -- weimingzi suites
```
