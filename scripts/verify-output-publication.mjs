import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { verifyOutputPublication } from "../src/shared/output-publication.ts";

const args = process.argv.slice(2);
if (args.length !== 1) {
  console.error("Usage: npm run verify:publication -- PATH_TO_MANIFEST");
  process.exitCode = 2;
} else {
  const manifest = resolve(args[0]);
  try {
    const document = JSON.parse(await readFile(manifest, "utf8"));
    const complete = await verifyOutputPublication(document.publication);
    console.log(JSON.stringify({ manifest, complete }));
    process.exitCode = complete ? 0 : 1;
  } catch {
    console.error(JSON.stringify({ manifest, complete: false, error: "output_publication_unverifiable" }));
    process.exitCode = 1;
  }
}
