# AGENTS.md — pi-posttrain-loop

Node >= 22.19 (built-in `node:sqlite`, TypeScript ESM via `tsx`) + Python 3 (scripts).

## Core Domain Invariants
1. **Strict `train` / `test` / `dpo` split isolation**: Deterministic hashing assigns every video/book to a single split. Training exports must never leak `test`-split items; `eval` only imports `test`-split sources.
2. **CoT source-blindness**: `src/reasoning/` must never pass source transcript text into CoT generation or judging prompts.
3. **STEM host-verified math**: `src/stem/ledger.ts` executes all calculations, `@id` dependencies, and SI unit conversions on the host; final prose references `{{result:id}}` placeholders rendered by the host.
4. **Windows SQLite safety**: Always close `DatabaseSync` / store handles in `finally` blocks so temp directories clean up cleanly on Windows.

## Verification
```bash
npm run check
```
