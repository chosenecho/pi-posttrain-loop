import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";

const repo = "chosenecho/textbook-summaries-archive";
const tag = "v2026.12.04";
const assetId = 831001095;
const compressedSize = 114725106;
const chunkSize = 8 * 1024 * 1024;
const expectedSha256 = "9d3ba296aec61e34fabcd74282c6721912ea46199b48244313756ac9706f1f73";
const destination = fileURLToPath(new URL("../../data/textbook/textbook-corpus.sqlite", import.meta.url));

async function* downloadAsset(): AsyncGenerator<Buffer> {
  const token = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
  const response = await fetch(`https://api.github.com/repos/${repo}/releases/assets/${assetId}?download=${randomUUID()}`, {
    redirect: "manual",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/octet-stream" },
  });
  const location = response.headers.get("location");
  await response.body?.cancel();
  if (response.status !== 302 || !location) throw new Error(`获取 Release 下载地址失败（HTTP ${response.status}）`);

  // Bounded range requests avoid the connection reset seen on full-asset transfers.
  for (let start = 0; start < compressedSize; start += chunkSize) {
    const end = Math.min(start + chunkSize, compressedSize) - 1;
    const part = await fetch(location, {
      headers: { Range: `bytes=${start}-${end}` },
      signal: AbortSignal.timeout(60_000),
    });
    if (part.status !== 206 || part.headers.get("content-range") !== `bytes ${start}-${end}/${compressedSize}`) {
      await part.body?.cancel();
      throw new Error(`下载区间 ${start}-${end} 的响应无效（HTTP ${part.status}）`);
    }
    const chunk = Buffer.from(await part.arrayBuffer());
    if (chunk.length !== end - start + 1) throw new Error(`下载区间 ${start}-${end} 的长度不匹配`);
    yield chunk;
  }
}

async function importCorpus(): Promise<void> {
  const existing = await stat(destination, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile()) throw new Error(`目标不是文件：${destination}`);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(destination)) hash.update(chunk);
    if (hash.digest("hex") !== expectedSha256) throw new Error(`目标已存在且校验值不同：${destination}`);
    console.log(`已导入并校验 ${repo}@${tag} → ${destination}`);
    return;
  }

  const parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  const temporaryDir = await mkdtemp(join(parent, ".textbook-import-"));
  try {
    const database = join(temporaryDir, "textbooks.sqlite");
    const hash = createHash("sha256");
    const checksum = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(downloadAsset(), createGunzip(), checksum, createWriteStream(database));
    if (hash.digest("hex") !== expectedSha256) throw new Error(`${tag} 的 SQLite 文件 SHA-256 校验失败`);

    // Publish the complete snapshot atomically, failing if another process already created the target.
    await link(database, destination);
    console.log(`已导入 ${repo}@${tag} → ${destination}`);
  } finally {
    await rm(temporaryDir, { recursive: true, force: true });
  }
}

await importCorpus();
