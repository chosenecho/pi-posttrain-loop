import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";

const root = "output/bench/baseline";
const paths = ["package.json", "package-lock.json", "tsconfig.json", "AGENTS.md", "README.md"];
if (readdirSync(".").includes("requirements-dev.txt")) paths.push("requirements-dev.txt");
for (const dir of ["src", "test", "scripts", "prompts", "skills", "docs", "bench"]) {
  for (const file of readdirSync(dir, { recursive: true })) {
    if (/\.(ts|py|md|mjs|json)$/.test(file)) paths.push(dir + "/" + file.replaceAll("\\", "/"));
  }
}
const digest = (data) => createHash("sha256").update(data).digest("hex");
const files = Object.fromEntries(paths.sort().map((path) => [path, digest(readFileSync(path))]));
if (process.argv.includes("--verify")) {
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  for (const [path, hash] of Object.entries(manifest.files)) {
    if (digest(readFileSync(join(root, path))) !== hash) throw new Error("Damaged snapshot " + path);
    if (/^(prompts|skills)\//.test(path) && files[path] !== hash) throw new Error("Changed asset " + path);
  }
  console.log("Verified", Object.keys(manifest.files).length, "baseline files");
} else {
  mkdirSync(dirname(root), { recursive: true });
  mkdirSync(root);
  for (const path of paths) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), readFileSync(path));
  }
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  writeFileSync(join(root, "manifest.json"), JSON.stringify({ head, node: process.version, files }, null, 2));
  console.log(root, paths.length, "files", digest(JSON.stringify(files)));
}
