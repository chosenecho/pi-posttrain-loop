#!/usr/bin/env node
/** Rebuild tracked diagrams from their editable Archify JSON sources. */
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const diagrams = [
  { id: 'architecture', type: 'architecture', source: 'project.architecture.json', output: 'project-architecture' },
  { id: 'synth', type: 'sequence', source: 'synth.sequence.json', output: 'synth-sequence' },
  { id: 'cot', type: 'sequence', source: 'cot.sequence.json', output: 'cot-sequence' },
  { id: 'eval-build', type: 'sequence', source: 'eval-build.sequence.json', output: 'eval-build-sequence' },
  { id: 'eval-run', type: 'sequence', source: 'eval-run.sequence.json', output: 'eval-run-sequence' },
];
const usage = `Usage: node scripts/render-architecture.mjs --archify <absolute-path-to-archify.mjs> [--only <id>] [--visual]

ARCHIFY_CLI can supply the CLI path instead of --archify.
IDs: ${diagrams.map(({ id }) => id).join(', ')}.
Builds HTML + delivery receipt + light SVG, serially; all finalize gates must pass.
--visual additionally captures light/dark browser evidence under ignored .archify/.
It does not change repository revisions or source references in the JSON sources.`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

let cli = process.env.ARCHIFY_CLI;
let only;
let visual = false;
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index++) {
  const flag = args[index];
  if (flag === '--help' || flag === '-h') {
    console.log(usage);
    process.exit(0);
  }
  if (flag === '--visual') {
    visual = true;
    continue;
  }
  if (flag === '--archify' || flag === '--only') {
    const value = args[++index];
    if (!value || value.startsWith('--')) fail(`Missing value for ${flag}.\n${usage}`);
    if (flag === '--archify') cli = value;
    else only = value;
    continue;
  }
  fail(`Unknown argument: ${flag}.\n${usage}`);
}

if (only && !diagrams.some(({ id }) => id === only)) fail(`Unknown diagram: ${only}.\n${usage}`);
if (!cli) fail(`Set ARCHIFY_CLI or pass --archify.\n${usage}`);
cli = resolve(cli);
const exporter = join(dirname(cli), 'export-svg.mjs');
if (!existsSync(cli) || !existsSync(exporter)) fail('Expected Archify bin/archify.mjs and bin/export-svg.mjs.');

function run(script, argv) {
  const result = spawnSync(process.execPath, [script, ...argv], { cwd: root, stdio: 'inherit' });
  if (result.error) fail(result.error.message);
  if (result.status !== 0) fail(`Diagram command failed (exit ${result.status ?? result.signal}).`);
}

const selected = diagrams.filter(({ id }) => !only || only === id);
// Fresh evidence for every invocation; never overwrite a prior browser review.
const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
const evidenceRoot = join(root, '.archify', 'docs-diagrams', stamp);
for (const { id, type, source, output } of selected) {
  const sourcePath = join(root, 'docs', 'diagrams', source);
  const htmlPath = join(root, 'docs', 'diagrams', `${output}.html`);
  const svgPath = join(root, 'docs', 'diagrams', `${output}.svg`);
  const evidencePath = join(evidenceRoot, id);
  const spec = JSON.parse(readFileSync(sourcePath, 'utf8'));
  if (spec.diagram_type !== type || spec.meta?.output !== `docs/diagrams/${output}.html`) {
    fail(`${source}: diagram_type or meta.output does not match its declared build target.`);
  }
  if (!/^[a-f0-9]{40}$/i.test(spec.meta?.repository?.revision ?? '')) {
    fail(`${source}: pin a full repository commit before rebuilding.`);
  }
  mkdirSync(evidencePath, { recursive: true });
  console.log(`\nBuilding ${id} from ${source}`);
  // Deliveries share a directory lock. Complete each pipeline before the next.
  run(cli, ['finalize', type, sourcePath, htmlPath, '--repo-root', root,
    '--quality', 'showcase', '--out-dir', evidencePath, '--json']);
  const receiptPath = join(evidencePath, `${output}.finalize-summary.json`);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  if (receipt.ok !== true || ['validate', 'deliver', 'check', 'browser-check'].some(gate => receipt.gates?.[gate] !== 'pass')) {
    fail(`${id}: required finalize gates did not all pass. Inspect ${receiptPath}`);
  }
  if (receipt.repositoryReferences?.status !== 'verified') {
    fail(`${id}: repository source references were not verified.`);
  }
  // The exporter requires a new destination; replace the tracked SVG only after success.
  const stagedSvgPath = join(evidencePath, `${output}.svg`);
  run(exporter, [htmlPath, stagedSvgPath, 'light']);
  renameSync(stagedSvgPath, svgPath);
  if (visual) {
    run(cli, ['visual-check', htmlPath, '--summary', '--require-provenance',
      '--out-dir', join(evidencePath, 'visual-check')]);
  }
}
console.log(`\nBuilt ${selected.length} diagram(s). Browser evidence: ${evidenceRoot}`);
