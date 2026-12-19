import type { DatabaseSync } from "node:sqlite";
import { id } from "./recipe.js";
import type { Message } from "./store.js";

export interface RawResultTurnRow {
  result_id: number;
  run_id: number;
  source_profile: string | null;
  question_id: number;
  material_id: number;
  video_id: string;
  turn_count: number;
  turn_no: number;
  attempt_id: number;
  user_content: string;
  assistant_content: string;
}

// Legacy IDs are positive row IDs. Negative content IDs stay stable across
// resumed batches, reordering and VACUUM. Never use a transient outcome rowid.
function key(...parts: unknown[]) {
  return -1 - Number.parseInt(id(...parts).slice(0, 13), 16);
}

/** Shared by CoT and DPO. The projection intentionally never selects source text. */
export function readProductionTurns(db: DatabaseSync, runs?: number[]): RawResultTurnRow[] {
  const rows: RawResultTurnRow[] = [];
  const ids = new Set<number>();
  const dialogues = db.prepare(`
    SELECT o.batch,o.combo,o.plan,o.prompt,o.source_key,o.messages,s.source,s.rowid AS material
    FROM outcomes o JOIN sources s ON o.source_key=s.key
    WHERE o.state='pass' AND (? IS NULL OR o.batch IN (SELECT value FROM json_each(?)))
    ORDER BY o.batch,o.source_key,o.prompt`);
  const filter = runs ? JSON.stringify(runs) : null;
  for (const record of dialogues.iterate(filter, filter)) {
    const messages: Message[] = JSON.parse(String(record.messages));
    if (!Array.isArray(messages) || !messages.length || messages.length % 2 ||
        messages[0]?.content !== record.prompt ||
        messages.some((m, i) => m?.role !== (i % 2 ? "assistant" : "user") ||
          typeof m.content !== "string" || !m.content.trim()))
      throw Error("SFT 合格对话轮次或内容无效");
    const question = key(record.source_key, record.prompt);
    const result = key(record.source_key, record.combo, record.plan, record.messages);
    if (ids.has(result)) throw Error("SFT 对话标识冲突");
    ids.add(result);
    for (let i = 0; i < messages.length; i += 2) {
      const attempt = key(result, i / 2 + 1);
      if (ids.has(attempt)) throw Error("SFT 轮次标识冲突");
      ids.add(attempt);
      rows.push({
        result_id: result, question_id: question, attempt_id: attempt,
        run_id: Number(record.batch), source_profile: "production",
        material_id: Number(record.material), video_id: String(record.source),
        turn_count: messages.length / 2, turn_no: i / 2 + 1,
        user_content: messages[i].content, assistant_content: messages[i + 1].content,
      });
    }
  }
  return rows;
}
