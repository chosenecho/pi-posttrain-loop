# pi-posttrain-loop

SQLite-backed post-training SFT synthesis, source-blind CoT reasoning backfill, and adversarial blind evaluation built on `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`.

## Pipelines (`npm run <sft|cot|eval> -- <weimingzi|textbook> <action>`)

Three independent pipelines over two parallel corpora (`weimingzi` video transcripts & `textbook` compiled textbooks), plus a unified read-only `npm run status`:

- **`sft`** (`src/sft/` + `src/textbook/`):
  - `weimingzi` (`data/weimingzi-sft-cot.sqlite`): Pure DB-backed atomic stages (`status`, `questions`, `dialogue`, `export`) across 8 Skill-driven profiles (`short`, `medium`, `long`, `xlong`, `trap`, `search`, `todo`, `clarify`) with decoupled skill-via-input injection.
  - `textbook` (`data/textbook.sqlite`): Pure DB-backed quantitative textbook dialogue synthesis (`status`, `run`, `export`) with host-side arithmetic/unit ledger (`ledger.ts`) and placeholder substitution (`{{result:id}}`).
- **`cot`** (`src/cot/`, `data/weimingzi-sft-cot.sqlite`): Source-blind Chain-of-Thought backfill & verification — generates `<think>...</think>` reasoning strictly from `question` + `answer` without leaking source transcripts (`weimingzi`; `textbook` reserved).
- **`eval`** (`src/eval/`, `data/weimingzi-eval.sqlite`): Isolated pure DB-backed atomic evaluation pipeline (`build`, `calibrate`, `freeze`, `evaluate`, `report`, `compare`, `inspect`, `suites`) with decoupled skill-via-input injection (`weimingzi`; `textbook` reserved).
- **`scripts/`**: ModelScope dataset publisher (`publish_modelscope.py`).

See [docs/workflows.md](docs/workflows.md) for end-to-end command examples.

## Quick Start

```bash
npm ci
cp .env.example .env

npm run status
npm run sft -- weimingzi questions --profile medium --limit 10
npm run sft -- weimingzi dialogue --profile medium --only-unjudged
npm run sft -- weimingzi export --out output/train.jsonl
npm run cot -- weimingzi pilot
npm run cot -- weimingzi export
npm run eval -- weimingzi suites
```

## Verification

```bash
npm run check        # tsc --noEmit + tsx --test test/*.test.ts + Python script unittests
```
