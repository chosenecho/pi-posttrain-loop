import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import ts from "typescript";

function countTs(path) {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  const lines = new Set();
  function visit(node) {
    if (node.kind === ts.SyntaxKind.EndOfFileToken || node.kind === ts.SyntaxKind.JSDoc) return;
    const children = node.getChildren(source);
    if (children.length) return children.forEach(visit);
    const start = node.getStart(source);
    for (const [i, line] of source.text.slice(start, node.end).split("\n").entries()) {
      if (line.trim()) lines.add(source.getLineAndCharacterOfPosition(start).line + i);
    }
  }
  visit(source);
  return lines.size;
}
const py = `
import io,json,tokenize,sys
def count(path):
    lines=set()
    with tokenize.open(path) as f:
        for t in tokenize.generate_tokens(f.readline):
            if t.type != tokenize.COMMENT:
                lines.update(t.start[0]+i for i,line in enumerate(t.string.splitlines()) if line.strip())
    return len(lines)
print(json.dumps([count(path) for path in json.load(sys.stdin)]))
`;
mkdirSync("output/bench", { recursive: true });
for (const [name, root] of [
  ["baseline", "output/bench/baseline"],
  ["current", "."],
]) {
  if (!existsSync(root)) continue;
  const files = ["src", "test", "scripts", "bench"]
    .flatMap((dir) => readdirSync(join(root, dir), { recursive: true }).map((p) => dir + "/" + p.replaceAll("\\", "/")))
    .filter((p) => /\.(ts|mjs|py)$/.test(p))
    .sort();
  const python = files.filter((p) => p.endsWith(".py")).map((p) => join(root, p));
  const counts = JSON.parse(
    execFileSync(process.env.PYTHON || "python", ["-c", py], { input: JSON.stringify(python), encoding: "utf8" }),
  );
  const totals = {};
  const rows = files.map((path) => {
    const group = /^(test|bench)\/|^scripts\/(tests\/|test[_-])/.test(path) ? "verification" : "production";
    const lang = path.split(".").at(-1);
    const lines = lang === "py" ? counts.shift() : countTs(join(root, path));
    const key = group + "." + lang;
    totals[key] = (totals[key] || 0) + lines;
    totals[group] = (totals[group] || 0) + lines;
    return { path, group, lines };
  });
  console.log(name, totals);
  writeFileSync(
    "output/bench/size-" + name + ".json",
    JSON.stringify({ typescript: ts.version, totals, rows }, null, 2),
  );
}
