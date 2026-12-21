import { parseArgs } from "node:util";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DEFAULT_PRODUCTION_DB } from "../../shared/paths.js";
import { protectedSftFiles, resolveAndValidateOutputPlan } from "../../shared/output-plan.js";
import { readEngineConfig, createPiClient } from "../../engine/index.js";
import { ordinary, distinction, recipe, rejudge, roles } from "./recipe.js";
import { openStore, job } from "./store.js";
import { produce } from "./workflow.js";
import type { Rates } from "./meter.js";

export async function productionCli(args: string[]) {
  const {
    values: v,
    positionals: [action, ...extra],
  } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      input: { type: "string" },
      db: { type: "string", default: DEFAULT_PRODUCTION_DB },
      out: { type: "string" },
      plan: { type: "string", default: "ordinary" },
      question: { type: "string" },
      answer: { type: "string" },
      judge: { type: "string" },
      followup: { type: "string" },
      turns: { type: "string", default: "1" },
      limit: { type: "string", default: "2" },
      attempts: { type: "string", default: "3" },
      concurrency: { type: "string", default: "3" },
      "rejudge-from": { type: "string" },
      rates: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (v.help || !action) {
    console.log(
      "npm run sft -- produce <run|status|export|inspect> --input PATH [--plan ordinary|distinction] [--db PATH] [--out NEW_FILE] [--turns N] [--limit N] [--attempts N] [--concurrency N] [--question a,b] [--answer a,b] [--judge a,b] [--followup a,b] [--rates PATH] [--rejudge-from BATCH]",
    );
    return;
  }
  if (
    extra.length ||
    !["run", "status", "export", "inspect"].includes(action) ||
    !v.input ||
    !["ordinary", "distinction"].includes(v.plan)
  )
    throw Error("检查动作、--input 和 --plan");
  const selected = { ...(v.plan === "ordinary" ? ordinary : distinction) };
  for (const role of roles)
    if (v[role] !== undefined) {
      const names = v[role]!.split(",").map((n) => n.trim());
      selected[role] = names;
    }
  let r = await recipe(
    selected,
    Number(v.limit),
    Number(v.turns),
    Number(v.attempts),
  );
  const materials = [
    ...new Map(
      readFileSync(v.input, "utf8")
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l) => {
          const m = job(JSON.parse(l));
          return [m.key, m] as const;
        }),
    ).values(),
  ];
  if (!materials.length) throw Error("材料为空");
  const rates: Rates | undefined = v.rates
    ? JSON.parse(readFileSync(v.rates, "utf8"))
    : undefined;
  if (
    v.rates &&
    (!rates ||
      !rates.currency ||
      ![rates.input, rates.cacheRead, rates.cacheWrite, rates.output].every(
        (n) => Number.isFinite(n) && n >= 0,
      ))
  )
    throw Error("价格表不完整");
  const { store, close } = openStore(resolve(v.db), action !== "run");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  try {
    if (v["rejudge-from"] !== undefined) {
      const prior = store.db.prepare("SELECT recipe FROM batches WHERE id=?").get(v["rejudge-from"]);
      if (!prior) throw Error("找不到复审来源批次");
      r = rejudge(r, JSON.parse(String(prior.recipe)));
    }
    let run;
    if (action === "run") {
      const config = readEngineConfig();
      run = await produce({
        store,
        materials,
        recipe: r,
        client: createPiClient(config),
        model: config.endpoint.modelId,
        concurrency: Number(v.concurrency),
        rates,
        signal: controller.signal,
      });
      if (run.failed) process.exitCode = 1;
    }
    const { progress, samples } = store.snapshot(materials, r);
    if (action === "export" || action === "inspect") {
      if (!v.out) throw Error("需要 --out");
      const { out } = resolveAndValidateOutputPlan(
        { out: v.out },
        [v.input, ...protectedSftFiles(v.db)],
      );
      const lines =
        action === "inspect" ? store.inspect(materials, r) : samples;
      if (!lines.length) throw Error("没有可导出的记录");
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, lines.join("\n") + "\n", { flag: "wx" });
    }
    console.log(
      JSON.stringify(
        { questions: r.questions, dialogue: r.dialogue, progress, run },
        null,
        2,
      ),
    );
  } finally {
    process.off("SIGINT", cancel);
    close();
  }
}
