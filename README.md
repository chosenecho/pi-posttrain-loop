# pi-posttrain-loop

SQLite-backed post-training data synthesis, blind CoT reasoning backfill, STEM quantitative dialogue generation, and adversarial blind evaluation built on `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`.

## Modules & CLI (`npm run dm -- <domain> <cmd>`)

- **`synth`** (`src/synth/`, `data/datamaker.sqlite`): Multi-turn SFT/DPO dialogue synthesis from transcript corpora with deterministic `train` / `test` / `dpo` split isolation (`split-hash.ts` + `training-export-policy.ts`).
- **`cot`** (`src/reasoning/`): Source-blind Chain-of-Thought backfill & verification — generates `<think>...</think>` reasoning strictly from `question` + `answer` without leaking source transcripts.
- **`eval`** (`src/eval/`, `data/eval.sqlite`): Isolated `test`-split probe construction, difficulty calibration, suite freezing, blind candidate evaluation, grading, and comparison reports.
- **`stem`** (`src/stem/`, `data/stem.sqlite`): Quantitative textbook dialogue synthesis with host-side arithmetic/unit ledger (`ledger.ts`) and placeholder substitution (`{{result:id}}`).
- **`scripts/`**: ModelScope dataset publisher (`publish_modelscope.py`) and corpus exporter (`weimingzi/export_weimingzi.py`).

See [docs/workflows.md](docs/workflows.md) for end-to-end command examples.

## Quick Start

```bash
npm ci
cp .env.example .env

npm run dm -- synth status
npm run dm -- eval suites
npm run dm -- stem --help
```

## Verification

```bash
npm run check        # tsc --noEmit + tsx --test test/*.test.ts + Python script unittests
```
