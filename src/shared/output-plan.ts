import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { nonEmpty } from "./schema.js";

interface FileIdentity {
  path: string;
  dev?: bigint;
  ino?: bigint;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function assertOrdinaryWindowsPath(path: string): void {
  if (process.platform !== "win32") return;
  // Check the original spelling: resolving `file:stream/../out` can erase the stream.
  const withoutDrive = path.replace(/^(?:\\\\[?.]\\)?[a-z]:/i, "");
  const hasDeviceSegment = withoutDrive.split(/[\\/\\\\]/).some((segment) =>
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|[ .]*$)/i.test(segment));
  if (withoutDrive.includes(":") || hasDeviceSegment) {
    throw new Error("output_path_conflict: Windows 输出及受保护文件必须使用普通文件路径");
  }
}

function fileIdentity(path: string): FileIdentity {
  let current = resolve(path);
  const remainder: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      const canonical = join(real, ...remainder);
      const identity: FileIdentity = {
        path: process.platform === "win32" ? canonical.toLowerCase() : canonical,
      };
      const stat = statSync(real, { bigint: true });
      if (remainder.length === 0) {
        identity.dev = stat.dev;
        identity.ino = stat.ino;
      } else if (!stat.isDirectory()) {
        // Windows realpath may report ENOENT for a child of a regular file.
        throw Object.assign(new Error("ENOTDIR: 输出路径的父级必须是目录"), { code: "ENOTDIR" });
      }
      return identity;
    } catch (error) {
      if (!isMissing(error)) throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      remainder.unshift(basename(current));
      current = parent;
    }
  }
}

function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.path === b.path ||
    (a.ino !== undefined && b.ino !== undefined && a.dev === b.dev && a.ino === b.ino);
}

/** Resolve the complete output set before any directory creation or file write. */
export function resolveAndValidateOutputPlan<T extends Record<string, string | undefined>>(
  outputs: T,
  protectedFiles: readonly string[] = [],
  protectedDirectories: readonly string[] = [],
): { [K in keyof T]: T[K] extends string ? string : string | undefined } {
  for (const path of [...Object.values(outputs), ...protectedFiles]) {
    if (path !== undefined) assertOrdinaryWindowsPath(path);
  }
  const resolved = Object.fromEntries(Object.entries(outputs).map(([name, path]) => [
    name, path === undefined ? undefined : resolve(nonEmpty(path, name)),
  ]));
  const protectedIdentities = protectedFiles.map(fileIdentity);
  const protectedRoots = protectedDirectories.map((dir) => fileIdentity(dir).path);
  const seen: FileIdentity[] = [];
  for (const path of Object.values(resolved)) {
    if (path === undefined) continue;
    const identity = fileIdentity(path);
    const inside = (root: string) => {
      const rel = relative(root, identity.path);
      return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
    };
    if (protectedRoots.some(inside)) throw new Error("output_path_conflict: 输出路径不得位于受保护的输入目录");
    // A missing SQLite companion must remain available as a file, even during recursive mkdir.
    if (protectedIdentities.some(other => inside(other.path)) ||
        [...seen, ...protectedIdentities].some(other => sameFile(identity, other))) {
      throw new Error("output_path_conflict: 输出路径必须互不相同且不得覆盖受保护文件");
    }
    seen.push(identity);
  }
  return resolved as { [K in keyof T]: T[K] extends string ? string : string | undefined };
}

/** SQLite companions are protected even when they do not exist yet. */
export function protectedDatabaseFiles(...paths: string[]): string[] {
  return paths.filter((path) => path !== ":memory:" && path !== "")
    .flatMap((path) => [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]);
}

/** The SFT work database and its separate SQLite writer lock may be opened through aliases. */
export function protectedSftFiles(...paths: string[]): string[] {
  const databases = new Set<string>();
  for (const path of paths) {
    if (path === ":memory:" || !path) continue;
    for (const db of [path, fileIdentity(path).path]) {
      databases.add(db);
      databases.add(db + ".lock");
      databases.add(fileIdentity(db + ".lock").path);
    }
  }
  return protectedDatabaseFiles(...databases);
}
