import type { DatabaseSync } from "node:sqlite";
import type { ToolStep } from "./types.js";

/** Read the tool transcript shared by SFT and CoT in their own connection. */
export function readAttemptSteps(db: DatabaseSync, ids: number[]): Map<number, ToolStep[]> {
  const steps = new Map<number, ToolStep[]>();
  if (!ids.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempt_tool_steps'").get())
    return steps;
  const rows = db
    .prepare(
      `
    SELECT attempt_id, step_no, tool_name, arguments_json, tool_output, pre_call_thought
    FROM attempt_tool_steps WHERE attempt_id IN (SELECT value FROM json_each(?))
    ORDER BY attempt_id, step_no
  `,
    )
    .iterate(JSON.stringify(ids));
  for (const row of rows) {
    const id = Number(row.attempt_id);
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(String(row.arguments_json));
    } catch {
      /* Legacy invalid JSON. */
    }
    const list = steps.get(id) ?? [];
    list.push({
      stepNo: Number(row.step_no),
      toolName: String(row.tool_name),
      arguments: args,
      toolOutput: String(row.tool_output),
      ...(row.pre_call_thought ? { preCallThought: String(row.pre_call_thought) } : {}),
    });
    steps.set(id, list);
  }
  return steps;
}
