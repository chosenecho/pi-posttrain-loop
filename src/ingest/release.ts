import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { DEFAULT_RELEASES_DIR } from "../shared/paths.js";
import {
  DEFAULT_WEIMINGZI_RELEASE_REPO,
  DEFAULT_WEIMINGZI_RELEASE_TAG,
  type ReleaseAssetManifest,
  type ReleaseManifest,
} from "./types.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface FetchReleaseOptions {
  readonly repo?: string;
  readonly tag?: string;
  readonly cacheDir?: string;
  readonly force?: boolean;
  readonly fetchFn?: FetchLike;
  readonly env?: NodeJS.ProcessEnv;
  readonly onProgress?: (message: string) => void;
}

export interface FetchReleaseResult {
  readonly repo: string;
  readonly tag: string;
  readonly releaseDir: string;
  readonly extractedDir: string;
  readonly dbPath: string;
  readonly manifest: ReleaseManifest;
  readonly downloadedAssets: string[];
  readonly reusedAssets: string[];
  readonly extractedFiles: number;
  readonly reusedExtraction: boolean;
}

interface ExtractedMarker {
  readonly tag: string;
  readonly repo: string;
  readonly assets: Record<string, string>;
  readonly extractedFiles: number;
}

export function sha256Buffer(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

export async function sha256File(filePath: string): Promise<string> {
  const buf = await readFile(filePath);
  return sha256Buffer(buf);
}

/** Parses GNU coreutils `SHA256SUMS.txt` (`<hex>  <filename>`). */
export function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) {
      throw new Error(`SHA256SUMS.txt 格式无效：${line}`);
    }
    const digest = match[1]!.toLowerCase();
    const name = match[2]!.trim();
    map.set(name, digest);
  }
  if (map.size === 0) {
    throw new Error("SHA256SUMS.txt 为空");
  }
  return map;
}

/** Resolves an archive or DB relative path safely under `baseDir`, blocking path traversal. */
export function resolveSafeSubpath(baseDir: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!normalized || normalized.includes("\0")) {
    throw new Error(`非法相对路径：${JSON.stringify(relPath)}`);
  }
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`禁止绝对路径：${relPath}`);
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "..")) {
    throw new Error(`禁止路径穿越：${relPath}`);
  }
  const baseAbs = resolve(baseDir);
  const targetAbs = resolve(baseAbs, ...segments);
  const rel = relative(baseAbs, targetAbs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`路径越界：${relPath}`);
  }
  return targetAbs;
}

function readTarString(header: Buffer, start: number, length: number): string {
  const slice = header.subarray(start, start + length);
  const nul = slice.indexOf(0);
  const end = nul >= 0 ? nul : slice.length;
  return slice.subarray(0, end).toString("utf8");
}

function readTarOctal(header: Buffer, start: number, length: number): number {
  const slice = header.subarray(start, start + length);
  // GNU base-256 binary size encoding
  if ((slice[0]! & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < slice.length; i++) {
      val = val * 256 + slice[i]!;
    }
    return val;
  }
  const str = readTarString(header, start, length).trim();
  if (!str) return 0;
  const parsed = Number.parseInt(str, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`tar 头部八进制字段无效：${str}`);
  }
  return parsed;
}

function parsePaxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const spaceIdx = data.indexOf(0x20, offset);
    if (spaceIdx < 0) break;
    const recLen = Number.parseInt(data.subarray(offset, spaceIdx).toString("ascii"), 10);
    if (!Number.isFinite(recLen) || recLen <= 0 || offset + recLen > data.length) break;
    const body = data.subarray(spaceIdx + 1, offset + recLen);
    // Strip trailing newline
    const trimmed = body.length > 0 && body[body.length - 1] === 0x0a ? body.subarray(0, body.length - 1) : body;
    const eqIdx = trimmed.indexOf(0x3d);
    if (eqIdx > 0) {
      const key = trimmed.subarray(0, eqIdx).toString("utf8");
      const value = trimmed.subarray(eqIdx + 1).toString("utf8");
      records.set(key, value);
    }
    offset += recLen;
  }
  return records;
}

/**
 * Pure Node.js safe `.tar.gz` extractor supporting ustar prefix, PAX (`x`/`g`)
 * UTF-8 long paths, and GNU LongName (`L`), with strict path-traversal rejection.
 */
export async function extractTarGzSafe(archiveBuffer: Buffer, destDir: string): Promise<string[]> {
  const tarBuf = gunzipSync(archiveBuffer);
  const extracted: string[] = [];
  const globalPax = new Map<string, string>();
  let nextPax: Map<string, string> | null = null;
  let nextGnuLongName: string | null = null;

  let offset = 0;
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end of archive
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readTarString(header, 0, 100);
    const rawPrefix = readTarString(header, 345, 155);
    const typeflag = String.fromCharCode(header[156]! || 0x30);
    let size = readTarOctal(header, 124, 12);

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuf.length) {
      throw new Error(`tar 归档截断（条目 ${rawName} 越界）`);
    }
    const payload = tarBuf.subarray(dataStart, dataEnd);
    const paddedBlocks = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedBlocks;

    if (typeflag === "x") {
      nextPax = parsePaxRecords(payload);
      continue;
    }
    if (typeflag === "g") {
      for (const [k, v] of parsePaxRecords(payload)) {
        globalPax.set(k, v);
      }
      continue;
    }
    if (typeflag === "L") {
      const nul = payload.indexOf(0);
      nextGnuLongName = (nul >= 0 ? payload.subarray(0, nul) : payload).toString("utf8");
      continue;
    }

    const pax = nextPax;
    const gnuLongName = nextGnuLongName;
    nextPax = null;
    nextGnuLongName = null;

    if (pax?.has("size")) {
      const paxSize = Number.parseInt(pax.get("size")!, 10);
      if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize;
    }

    const entryPath =
      pax?.get("path") ??
      gnuLongName ??
      globalPax.get("path") ??
      (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);

    if (typeflag === "5") {
      // Directory entry: validate path and create directory
      const trimmed = entryPath.replace(/\/+$/, "");
      if (trimmed && trimmed !== ".") {
        const targetDir = resolveSafeSubpath(destDir, trimmed);
        await mkdir(targetDir, { recursive: true });
      }
      continue;
    }

    if (typeflag === "1" || typeflag === "2") {
      throw new Error(`tar 归档不允许包含链接条目：${entryPath}`);
    }

    if (typeflag === "0" || typeflag === "\0") {
      const targetPath = resolveSafeSubpath(destDir, entryPath);
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, payload);
      extracted.push(entryPath.replace(/\\/g, "/").replace(/^\.\/+/, ""));
    }
  }

  return extracted;
}

export function buildReleaseAssetUrl(repo: string, tag: string, assetName: string): string {
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
}

async function downloadBuffer(
  url: string,
  fetchFn: FetchLike,
  env: NodeJS.ProcessEnv,
): Promise<Buffer> {
  const token = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  const headers: Record<string, string> = {
    "User-Agent": "pi-posttrain-loop/ingest",
    Accept: "application/octet-stream",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetchFn(url, { headers, redirect: "follow" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText} (${url})`);
      }
      const arrayBuf = await res.arrayBuffer();
      return Buffer.from(arrayBuf);
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 1000));
      }
    }
  }
  throw new Error(`下载失败：${url}（${lastError instanceof Error ? lastError.message : String(lastError)}）`);
}

async function atomicWriteBuffer(destPath: string, data: Buffer): Promise<void> {
  await mkdir(dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, data);
  await rename(tmpPath, destPath);
}

function validateManifest(raw: unknown, expectedTag: string): ReleaseManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("MANIFEST.json 必须是 JSON 对象");
  }
  const obj = raw as Partial<ReleaseManifest>;
  if (typeof obj.tag !== "string" || !obj.tag.trim()) {
    throw new Error("MANIFEST.json 缺少 tag");
  }
  if (obj.tag !== expectedTag) {
    throw new Error(`MANIFEST.json tag 不一致：期望 ${expectedTag}，实际 ${obj.tag}`);
  }
  if (!Array.isArray(obj.assets) || obj.assets.length === 0) {
    throw new Error("MANIFEST.json 缺少 assets 列表");
  }
  return obj as ReleaseManifest;
}

/**
 * Downloads (with SHA-256 caching & verification) and safely extracts a
 * `weimingzi_archive` polished GitHub Release into `data/releases/<tag>/`.
 */
export async function fetchWeimingziRelease(
  options: FetchReleaseOptions = {},
): Promise<FetchReleaseResult> {
  const repo = options.repo?.trim() || DEFAULT_WEIMINGZI_RELEASE_REPO;
  const tag = options.tag?.trim() || DEFAULT_WEIMINGZI_RELEASE_TAG;
  const cacheRoot = resolve(options.cacheDir ?? DEFAULT_RELEASES_DIR);
  const releaseDir = join(cacheRoot, tag);
  const downloadsDir = join(releaseDir, "downloads");
  const extractedDir = join(releaseDir, "extracted");
  const markerPath = join(releaseDir, ".extracted.json");
  const fetchFn: FetchLike = options.fetchFn ?? ((input, init) => fetch(input, init));
  const env = options.env ?? process.env;
  const force = Boolean(options.force);

  await mkdir(downloadsDir, { recursive: true });

  // 1. Download or reuse SHA256SUMS.txt & MANIFEST.json
  const sumsPath = join(downloadsDir, "SHA256SUMS.txt");
  let sumsText: string;
  if (!force && existsSync(sumsPath)) {
    sumsText = await readFile(sumsPath, "utf8");
  } else {
    options.onProgress?.(`[ingest fetch] 下载 SHA256SUMS.txt (${repo}@${tag})...`);
    const buf = await downloadBuffer(buildReleaseAssetUrl(repo, tag, "SHA256SUMS.txt"), fetchFn, env);
    await atomicWriteBuffer(sumsPath, buf);
    sumsText = buf.toString("utf8");
  }
  const expectedSums = parseSha256Sums(sumsText);

  const manifestPath = join(downloadsDir, "MANIFEST.json");
  const expectedManifestSha = expectedSums.get("MANIFEST.json");
  if (!expectedManifestSha) {
    throw new Error("SHA256SUMS.txt 缺少 MANIFEST.json 校验项");
  }
  let manifestBuf: Buffer;
  if (!force && existsSync(manifestPath) && (await sha256File(manifestPath)) === expectedManifestSha) {
    manifestBuf = await readFile(manifestPath);
  } else {
    options.onProgress?.("[ingest fetch] 下载 MANIFEST.json...");
    manifestBuf = await downloadBuffer(buildReleaseAssetUrl(repo, tag, "MANIFEST.json"), fetchFn, env);
    const actualSha = sha256Buffer(manifestBuf);
    if (actualSha !== expectedManifestSha) {
      throw new Error(`MANIFEST.json SHA-256 校验失败：期望 ${expectedManifestSha}，实际 ${actualSha}`);
    }
    await atomicWriteBuffer(manifestPath, manifestBuf);
  }
  const manifest = validateManifest(JSON.parse(manifestBuf.toString("utf8")), tag);

  // 2. Download & verify all polished tar.gz assets
  const polishedAssets: ReleaseAssetManifest[] = manifest.assets.filter(
    (a) => a.module === "polished" && a.name.endsWith(".tar.gz"),
  );
  if (polishedAssets.length === 0) {
    throw new Error(`MANIFEST.json 中未找到 module=polished 的 .tar.gz 资产（tag=${tag}）`);
  }

  const downloadedAssets: string[] = [];
  const reusedAssets: string[] = [];
  const verifiedAssetMap: Record<string, string> = {};

  for (const asset of polishedAssets) {
    const sumFromFile = expectedSums.get(asset.name);
    const expectedSha = asset.sha256.toLowerCase();
    if (!sumFromFile || sumFromFile !== expectedSha) {
      throw new Error(`资产 ${asset.name} 在 MANIFEST.json 与 SHA256SUMS.txt 中的 SHA-256 不一致`);
    }
    const localPath = join(downloadsDir, asset.name);
    if (!force && existsSync(localPath)) {
      const existingSha = await sha256File(localPath);
      if (existingSha === expectedSha) {
        reusedAssets.push(asset.name);
        verifiedAssetMap[asset.name] = expectedSha;
        options.onProgress?.(`[ingest fetch] 复用已校验缓存：${asset.name}`);
        continue;
      }
    }
    options.onProgress?.(
      `[ingest fetch] 下载 ${asset.name} (${(asset.archive_bytes / (1024 * 1024)).toFixed(2)} MiB)...`,
    );
    const buf = await downloadBuffer(buildReleaseAssetUrl(repo, tag, asset.name), fetchFn, env);
    const actualSha = sha256Buffer(buf);
    if (actualSha !== expectedSha) {
      throw new Error(`资产 ${asset.name} SHA-256 校验失败：期望 ${expectedSha}，实际 ${actualSha}`);
    }
    await atomicWriteBuffer(localPath, buf);
    downloadedAssets.push(asset.name);
    verifiedAssetMap[asset.name] = expectedSha;
  }

  // 3. Extract archives safely if marker missing or outdated
  const dbPath = join(extractedDir, "data", "db", "polished.db");
  let reusedExtraction = false;
  let extractedFiles = 0;

  if (!force && existsSync(markerPath) && existsSync(dbPath)) {
    try {
      const marker = JSON.parse(await readFile(markerPath, "utf8")) as ExtractedMarker;
      const sameTag = marker.tag === tag && marker.repo === repo;
      const sameAssets =
        Object.keys(verifiedAssetMap).length === Object.keys(marker.assets ?? {}).length &&
        Object.entries(verifiedAssetMap).every(([k, v]) => marker.assets[k] === v);
      if (sameTag && sameAssets) {
        reusedExtraction = true;
        extractedFiles = marker.extractedFiles;
        options.onProgress?.(`[ingest fetch] 复用已解压目录：${extractedDir}（${extractedFiles} 文件）`);
      }
    } catch {
      // Corrupted marker -> re-extract
    }
  }

  if (!reusedExtraction) {
    await rm(extractedDir, { recursive: true, force: true });
    await mkdir(extractedDir, { recursive: true });
    for (const asset of polishedAssets) {
      options.onProgress?.(`[ingest fetch] 解压 ${asset.name}...`);
      const archiveBuf = await readFile(join(downloadsDir, asset.name));
      const files = await extractTarGzSafe(archiveBuf, extractedDir);
      if (files.length !== asset.files) {
        throw new Error(`资产 ${asset.name} 解压文件数不匹配：清单声明 ${asset.files}，实际 ${files.length}`);
      }
      extractedFiles += files.length;
    }
    if (!existsSync(dbPath)) {
      throw new Error(`解压完成后未找到索引库：${dbPath}`);
    }
    const marker: ExtractedMarker = {
      tag,
      repo,
      assets: verifiedAssetMap,
      extractedFiles,
    };
    await atomicWriteBuffer(markerPath, Buffer.from(JSON.stringify(marker, null, 2), "utf8"));
  }

  return {
    repo,
    tag,
    releaseDir,
    extractedDir,
    dbPath,
    manifest,
    downloadedAssets,
    reusedAssets,
    extractedFiles,
    reusedExtraction,
  };
}
