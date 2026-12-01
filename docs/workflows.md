# Workflows

All workflows run through `npm run dm -- <domain> <subcommand>`.

## 1. Dialogue Synthesis (`synth`)
```bash
npm run dm -- synth split-init --input-dir <corpus_dir>
npm run dm -- synth run --input-dir <corpus_dir> --limit 20
npm run dm -- synth export --split train --out output/train.jsonl
```

## 2. Blind CoT Backfill (`cot`)
```bash
npm run dm -- cot backfill --db data/datamaker.sqlite --limit 20
npm run dm -- cot export --db data/datamaker.sqlite --out output/train-cot.jsonl
```

## 3. Isolated Evaluation (`eval`)
```bash
npm run dm -- eval make --suite eval-v1 --limit 10
npm run dm -- eval evaluate --suite eval-v1 --candidate model-v1 --out output/eval/model-v1.md
npm run dm -- eval compare --suites eval-v1 --baseline base --target model-v1 --out output/eval/compare.md
```

## 4. STEM Quantitative Synthesis (`stem`)
```bash
npm run dm -- stem run --input-dir <books_dir> --state-db <state.sqlite> --split train --limit 10
npm run dm -- stem export --db data/stem.sqlite --split train --out output/stem-train.jsonl
```
