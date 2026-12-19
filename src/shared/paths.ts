import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root directory (two levels up from `src/shared/paths.ts`). */
export const PROJECT_ROOT = fileURLToPath(new URL("../..", import.meta.url));

export const DEFAULT_WEIMINGZI_CORPUS_DB = join(PROJECT_ROOT, "data/weimingzi-corpus.sqlite");
export const DEFAULT_MAIN_DB = join(PROJECT_ROOT, "data/weimingzi-sft-cot.sqlite");
export const DEFAULT_CPT_DB = join(PROJECT_ROOT, "data/weimingzi-cpt.sqlite");
export const DEFAULT_DPO_DB = join(PROJECT_ROOT, "data/weimingzi-dpo.sqlite");
export const DEFAULT_EVAL_DB = join(PROJECT_ROOT, "data/weimingzi-eval.sqlite");
export const DEFAULT_TEXTBOOK_DB = join(PROJECT_ROOT, "data/textbook.sqlite");
export const DEFAULT_TEXTBOOK_CORPUS_DB = join(PROJECT_ROOT, "data/textbook/textbook-corpus.sqlite");
export const DEFAULT_RELEASES_DIR = join(PROJECT_ROOT, "data/releases");
export const DEFAULT_PROMPTS_DIR = join(PROJECT_ROOT, "prompts");
export const DEFAULT_CPT_PROMPTS_DIR = join(PROJECT_ROOT, "prompts/cpt");
export const DEFAULT_DPO_PROMPTS_DIR = join(PROJECT_ROOT, "prompts/dpo");
export const DEFAULT_EVAL_PROMPTS_DIR = join(PROJECT_ROOT, "prompts/eval");
export const DEFAULT_TEXTBOOK_PROMPTS_DIR = join(PROJECT_ROOT, "prompts/textbook");
export const DEFAULT_SKILLS_DIR = join(PROJECT_ROOT, "skills");
export const DEFAULT_DPO_SKILLS_DIR = join(PROJECT_ROOT, "skills/dpo");
export const DEFAULT_EVAL_SKILLS_DIR = join(PROJECT_ROOT, "skills/eval");
export const DEFAULT_TEXTBOOK_SKILLS_DIR = join(PROJECT_ROOT, "skills/textbook");
export const DEFAULT_PRODUCTION_DB = join(PROJECT_ROOT, "data/sft-production.sqlite");
