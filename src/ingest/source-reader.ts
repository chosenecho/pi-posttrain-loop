import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { extractVideoKey, normalizeText, sha256Hex } from "../shared/utils.js";
import { resolveSafeSubpath, sha256Buffer } from "./release.js";
import type { PolishedSourceDoc } from "./types.js";

export interface ReadPolishedSourceOptions {
  readonly sourceDir: string;
  readonly dbPath?: string;
  readonly groups?: readonly string[];
  readonly statuses?: readonly string[];
  readonly videoIds?: readonly string[];
  readonly verifySha256?: boolean;
}

interface RawPolishedRow {
  id: number;
  source_group: string;
  video_id: string;
  upload_date: string | null;
  title: string;
  source_url: string | null;
  duration_sec: number | null;
  part_count: number;
  polished_md_path: string;
  status: string;
  output_chars: number;
  output_bytes: number;
  output_sha256: string;
  audit_high: number;
  revision_failed: number;
}

/**
 * Resolves `polished.db` inside a release extract directory or local archive root.
 */
export function resolvePolishedDbPath(sourceDir: string, explicitDbPath?: string): string {
  if (explicitDbPath) {
    const abs = resolve(explicitDbPath);
    if (!existsSync(abs)) {
      throw new Error(`指定的 polished.db 不存在：${abs}`);
    }
    return abs;
  }
  const candidates = [
    join(resolve(sourceDir), "data", "db", "polished.db"),
    join(resolve(sourceDir), "extracted", "data", "db", "polished.db"),
    join(resolve(sourceDir), "polished.db"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`在 ${resolve(sourceDir)} 下未找到 data/db/polished.db`);
}

/**
 * Infers the root directory against which `polished_md_path` (`data/polished/...`) is resolved.
 */
export function resolveArchiveRoot(sourceDir: string): string {
  const abs = resolve(sourceDir);
  if (existsSync(join(abs, "data", "db", "polished.db"))) return abs;
  const extracted = join(abs, "extracted");
  if (existsSync(join(extracted, "data", "db", "polished.db"))) return extracted;
  return abs;
}

/**
 * Reads `polished_documents` from `polished.db` (strictly read-only) and loads each
 * Markdown transcript 1:1 verbatim, verifying SHA-256 against `output_sha256`.
 */
export async function readPolishedSourceDocs(
  options: ReadPolishedSourceOptions,
): Promise<PolishedSourceDoc[]> {
  const archiveRoot = resolveArchiveRoot(options.sourceDir);
  const dbPath = resolvePolishedDbPath(archiveRoot, options.dbPath);
  const verifySha = options.verifySha256 ?? true;

  let rows: RawPolishedRow[];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const colRows = db.prepare("PRAGMA table_info(polished_documents)").all() as Array<{ name: string }>;
    const cols = new Set(colRows.map((c) => c.name));
    const partCountExpr = cols.has("part_count") ? "part_count" : "1 AS part_count";
    const auditHighExpr = cols.has("audit_high") ? "audit_high" : "0 AS audit_high";
    const revisionFailedExpr = cols.has("revision_failed") ? "revision_failed" : "0 AS revision_failed";

    rows = db
      .prepare(
        `SELECT id, source_group, video_id, upload_date, title, source_url, duration_sec,
                ${partCountExpr},
                polished_md_path, status, output_chars, output_bytes, output_sha256,
                ${auditHighExpr}, ${revisionFailedExpr}
         FROM polished_documents
         ORDER BY id ASC`,
      )
      .all() as unknown as RawPolishedRow[];
  } finally {
    db.close();
  }

  const groupSet = options.groups && options.groups.length > 0 ? new Set(options.groups) : undefined;
  const statusSet = options.statuses && options.statuses.length > 0 ? new Set(options.statuses) : undefined;
  const videoFilter =
    options.videoIds && options.videoIds.length > 0
      ? new Set(options.videoIds.map((v) => v.trim()).filter(Boolean))
      : undefined;

  const docs: PolishedSourceDoc[] = [];

  for (const row of rows) {
    if (groupSet && !groupSet.has(row.source_group)) continue;
    if (statusSet && !statusSet.has(row.status)) continue;

    const videoId = String(row.video_id).trim();
    const videoKey = extractVideoKey(videoId);
    if (videoFilter && !videoFilter.has(videoId) && !videoFilter.has(videoKey)) continue;

    const mdAbsPath = resolveSafeSubpath(archiveRoot, row.polished_md_path);
    if (!existsSync(mdAbsPath)) {
      throw new Error(`找不到文稿文件：${row.polished_md_path}（video_id=${videoId}）`);
    }
    const rawBuf = await readFile(mdAbsPath);
    if (verifySha) {
      const actualSha = sha256Buffer(rawBuf);
      if (actualSha !== String(row.output_sha256).toLowerCase()) {
        throw new Error(
          `文稿 SHA-256 校验失败（${videoId}）：期望 ${row.output_sha256}，实际 ${actualSha}`,
        );
      }
    }

    const content = normalizeText(rawBuf.toString("utf8"));
    if (!content.trim()) {
      throw new Error(`文稿内容为空：${row.polished_md_path}（video_id=${videoId}）`);
    }

    docs.push({
      id: Number(row.id),
      sourceGroup: String(row.source_group),
      videoId,
      videoKey,
      uploadDate: row.upload_date === null ? null : String(row.upload_date),
      title: String(row.title),
      sourceUrl: row.source_url === null ? null : String(row.source_url),
      durationSec: row.duration_sec === null ? null : Number(row.duration_sec),
      partCount: Math.max(1, Number(row.part_count ?? 1)),
      polishedMdPath: String(row.polished_md_path).replace(/\\/g, "/"),
      status: String(row.status),
      outputChars: Number(row.output_chars),
      outputBytes: Number(row.output_bytes),
      outputSha256: String(row.output_sha256).toLowerCase(),
      auditHigh: Number(row.audit_high ?? 0),
      revisionFailed: Number(row.revision_failed ?? 0),
      content,
      contentSha256: sha256Hex(content),
    });
  }

  return docs;
}
