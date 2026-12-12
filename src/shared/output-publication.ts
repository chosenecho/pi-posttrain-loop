import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { throwIfAborted } from "./cancellation.js";
import { resolveAndValidateOutputPlan } from "./output-plan.js";

export interface PublicationFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface OutputPublication {
  version: 1;
  files: PublicationFile[];
}

interface StagedFile {
  temporary: string;
  destination: string;
}

const digest = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");

async function matches(file: PublicationFile): Promise<boolean> {
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    for await (const chunk of createReadStream(file.path)) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    return bytes === file.bytes && hash.digest("hex") === file.sha256;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function verifyOutputPublication(publication: OutputPublication): Promise<boolean> {
  if (publication?.version !== 1 || !Array.isArray(publication.files) || !publication.files.length) return false;
  const paths = new Set<string>();
  for (const file of publication.files) {
    if (!file || typeof file.path !== "string" || paths.has(file.path) || !await matches(file)) return false;
    paths.add(file.path);
  }
  return true;
}

/** Stage the complete set before replacing any output; publish the hash manifest last.
 * Multiple renames are not a transaction. Consumers must verify the manifest against
 * every file; an interrupted replacement may leave the previous manifest invalid.
 */
export async function publishOutputFiles(options: {
  files: readonly { path: string; content: string }[];
  manifest: { path?: string; content: Record<string, unknown> };
  signal?: AbortSignal;
}): Promise<Record<string, unknown> & { publication: OutputPublication }> {
  if (options.files.length === 0) throw new Error("output_publication_empty: 发布至少需要一个数据文件");
  const paths: Record<string, string | undefined> = { manifest: options.manifest.path };
  options.files.forEach((file, index) => { paths[`file${index}`] = file.path; });
  resolveAndValidateOutputPlan(paths);
  const publication: OutputPublication = {
    version: 1,
    files: options.files.map(file => ({
      path: resolve(file.path), sha256: digest(file.content), bytes: Buffer.byteLength(file.content, "utf8"),
    })),
  };
  const manifest = { ...options.manifest.content, publication };
  const staged: StagedFile[] = [];
  const temporaryFiles = new Set<string>();
  const stage = async (path: string, content: string, sha256 = digest(content)): Promise<void> => {
    throwIfAborted(options.signal);
    const destination = resolve(path);
    await mkdir(dirname(destination), { recursive: true });
    const temporary = join(dirname(destination), `.${basename(destination)}.${randomUUID()}.tmp`);
    const handle = await open(temporary, "wx", 0o600);
    temporaryFiles.add(temporary);
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!await matches({path:temporary,bytes:Buffer.byteLength(content),sha256})) throw new Error("output_integrity_error: 暂存输出摘要不匹配");
    staged.push({ temporary, destination });
  };
  try {
    for (const [i,file] of options.files.entries()) await stage(file.path, file.content, publication.files[i].sha256);
    if (options.manifest.path !== undefined) {
      await stage(options.manifest.path, JSON.stringify(manifest, null, 2) + "\n");
    }
    for (const file of staged) {
      throwIfAborted(options.signal);
      await rename(file.temporary, file.destination);
      temporaryFiles.delete(file.temporary);
    }
    return manifest;
  } finally {
    // Only paths created exclusively by this invocation are eligible for cleanup.
    await Promise.all([...temporaryFiles].map(async path => {
      try { await unlink(path); } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }));
  }
}
