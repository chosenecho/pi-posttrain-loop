# AGENTS.md — pi-posttrain-loop

Node >= 22.19 (built-in `node:sqlite`, TypeScript ESM via `tsx`) + Python 3 (`scripts/`).

## Orthogonal CLI Design: `<pipeline> <corpus> <action>`
All default paths live in `src/shared/paths.ts`; daily runs never need `--db` / `--eval-db`.

3 independent pipelines × 2 parallel corpora (`weimingzi` | `textbook`) + read-only `npm run status`:

| Pipeline | `weimingzi` (video transcript corpus) | `textbook` (compiled textbook corpus) |
| :--- | :--- | :--- |
| **`npm run sft --`** | `status`, `questions`, `dialogue`, `export` | `status`, `run`, `export` |
| **`npm run cot --`** | `pilot`, `full`, `review`, `export`, `status` | *(reserved, not yet implemented)* |
| **`npm run eval --`** | `build`, `calibrate`, `freeze`, `evaluate`, `report`, `compare`, `inspect`, `suites` | *(reserved, not yet implemented)* |

Common daily commands:
- Global read-only overview: `npm run status` (`npm run status -- --json`)
- SFT (`weimingzi` DB-backed atomic stages): `npm run sft -- weimingzi questions --profile medium --limit 10` / `npm run sft -- weimingzi dialogue --profile medium --only-unjudged` / `npm run sft -- weimingzi export --out output/train.jsonl`
- SFT (`textbook` DB-backed): `npm run sft -- textbook status` / `npm run sft -- textbook run --limit 10` / `npm run sft -- textbook export --out output/textbook-train.jsonl`
- CoT (`weimingzi`): `npm run cot -- weimingzi pilot` / `npm run cot -- weimingzi full` / `npm run cot -- weimingzi export`
- Eval (`weimingzi` DB-backed atomic stages): `npm run eval -- weimingzi build --limit 10` / `npm run eval -- weimingzi calibrate` / `npm run eval -- weimingzi freeze --suite eval-v1` / `npm run eval -- weimingzi evaluate --suite eval-v1 --candidate <name> --out output/eval/<name>.md`

## Fixed Data & SQLite Map
- `data/weimingzi-sft-cot.sqlite` — `weimingzi` SFT + CoT working DB (`sft` 8 profiles + `cot` blind traces; consumes pre-ingested `materials`).
- `data/weimingzi-eval.sqlite` — `weimingzi` isolated evaluation DB (consumes pre-ingested `source_materials` + immutable suites + blind candidate scores).
- `data/textbook.sqlite` — `textbook` isolated DB (consumes pre-ingested `books` for `sft textbook <status|run|export>`).

## Module Boundaries
- **Shared minimalist engine**: `src/engine/` (`config.ts`, `logger.ts`, `tool-audit.ts`, `pi-runner.ts`, `index.ts`) — global defaults, structured logging, Pi Agent orchestration/pacing/cancellation, and tool-audit observation; zero `node:sqlite`, zero prompt/skill isolation policy, zero loop framework, zero reverse domain imports.
- **Core production domains**: `src/sft/` (`weimingzi` SFT + `skills/<profile>/`), `src/cot/` (`weimingzi` CoT + `skills/cot-*/`), `src/textbook/` (`textbook` SFT + `prompts/textbook/`), `src/eval/` (`weimingzi` Eval + `prompts/eval/` + `skills/eval/`; `candidate-client.ts` intentionally bypasses `src/engine/` and Pi SDK).

## Core Domain Invariants
1. **Pure SQLite domain boundaries**: `src/sft/`, `src/cot/`, `src/textbook/`, and `src/eval/` consume pre-ingested materials directly from their own SQLite database — zero filesystem corpus scanning, zero in-TS `train`/`test` split tables, and zero cross-DB coupling (`weimingzi-eval.sqlite` never reads `weimingzi-sft-cot.sqlite`). Dataset splitting and ingestion happen upstream before hitting each domain's DB.
2. **Decoupled prompts & skills**: `prompts/` stay pure system prompts; `skills/` are loaded independently via each domain's `assets.ts` and injected through user JSON input (`skill` / `skills`) rather than concatenated into `systemPrompt`.
3. **CoT source-blindness**: `src/cot/` must never pass source transcript text into CoT generation or judging prompts.
4. **Textbook host-verified math**: `src/textbook/ledger.ts` executes all calculations, `@id` dependencies, and SI unit conversions on the host; final prose references `{{result:id}}` placeholders rendered by the host.
5. **Windows SQLite safety**: Always close `DatabaseSync` / store handles in `finally` blocks so temp directories clean up cleanly on Windows.

## Verification
```bash
npm run check
```
