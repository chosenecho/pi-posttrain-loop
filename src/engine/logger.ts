import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";
export type ActiveLogLevel = Exclude<LogLevel, "silent">;
export type LogFormat = "text" | "json";

export interface LogEntry {
  readonly timestamp: string;
  readonly level: ActiveLogLevel;
  readonly message: string;
  readonly fields?: Readonly<Record<string, unknown>>;
}

export type LogSink = (entry: LogEntry) => void;

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export interface CreateLoggerOptions {
  readonly level?: LogLevel;
  readonly format?: LogFormat;
  /** Optional append-only JSONL log file path. */
  readonly filePath?: string;
  /** Default fields attached to every log entry from this logger. */
  readonly bindings?: Record<string, unknown>;
  /** Write formatted logs to stderr (default true when no custom sink is given). Never writes to stdout. */
  readonly stderr?: boolean;
  /** Optional custom sink (useful for tests or custom log collectors). */
  readonly sink?: LogSink;
}

export interface LogEnvConfig {
  readonly level: LogLevel;
  readonly format: LogFormat;
  readonly filePath?: string;
}

const LOG_LEVEL_WEIGHT: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const SENSITIVE_KEY_PATTERN = /(api[-_]?key|authorization|secret|token|password|passwd|credential)/i;
const REDACTED_VALUE = "[REDACTED]";

export function parseLogLevel(raw: string, label = "LOG_LEVEL"): LogLevel {
  const normalized = raw.trim().toLowerCase();
  if (normalized in LOG_LEVEL_WEIGHT) {
    return normalized as LogLevel;
  }
  throw new Error(`${label} 必须是 debug、info、warn、error 或 silent`);
}

export function parseLogFormat(raw: string, label = "LOG_FORMAT"): LogFormat {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "text" || normalized === "json") {
    return normalized;
  }
  throw new Error(`${label} 必须是 text 或 json`);
}

/** Recursively redacts credentials and serializes Error instances safely. */
export function redactLogValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
    };
  }
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactLogValue(item, seen));
  }
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    output[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED_VALUE : redactLogValue(item, seen);
  }
  return output;
}

export function formatLogLine(entry: LogEntry, format: LogFormat): string {
  if (format === "json") {
    return JSON.stringify({
      ts: entry.timestamp,
      level: entry.level,
      msg: entry.message,
      ...(entry.fields && Object.keys(entry.fields).length > 0 ? entry.fields : {}),
    });
  }
  const tag = entry.level.toUpperCase().padEnd(5, " ");
  if (!entry.fields || Object.keys(entry.fields).length === 0) {
    return `${entry.timestamp} [${tag.trim()}] ${entry.message}`;
  }
  const pairs = Object.entries(entry.fields)
    .map(([key, val]) => `${key}=${typeof val === "string" ? JSON.stringify(val) : JSON.stringify(val)}`)
    .join(" ");
  return `${entry.timestamp} [${tag.trim()}] ${entry.message} ${pairs}`;
}

export function readLogConfig(env: NodeJS.ProcessEnv = process.env): LogEnvConfig {
  const hasExplicitLevel = Boolean(env.LOG_LEVEL?.trim());
  const filePath = env.LOG_FILE?.trim() ? resolve(env.LOG_FILE.trim()) : undefined;
  const level = hasExplicitLevel
    ? parseLogLevel(env.LOG_LEVEL!, "LOG_LEVEL")
    : filePath
      ? "info"
      : "silent";
  const format = env.LOG_FORMAT?.trim() ? parseLogFormat(env.LOG_FORMAT, "LOG_FORMAT") : "text";
  return {
    level,
    format,
    ...(filePath ? { filePath } : {}),
  };
}

export const noopLogger: Logger = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return noopLogger;
  },
});

/**
 * Creates a lightweight, zero-dependency structured logger.
 *
 * Writes human-readable or JSONL entries to `stderr` (never `stdout`) and/or an
 * append-only JSONL file, redacting sensitive keys automatically.
 */
export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const level = options.level ?? "info";
  if (level === "silent") return noopLogger;

  const minWeight = LOG_LEVEL_WEIGHT[level];
  const format = options.format ?? "text";
  const writeStderr = options.stderr ?? (options.sink === undefined);
  const filePath = options.filePath ? resolve(options.filePath) : undefined;
  const sink = options.sink;
  let dirEnsured = false;

  const baseBindings = options.bindings
    ? (redactLogValue(options.bindings) as Record<string, unknown>)
    : {};

  function emit(entryLevel: ActiveLogLevel, message: string, fields: Record<string, unknown> | undefined, bindings: Record<string, unknown>): void {
    if (LOG_LEVEL_WEIGHT[entryLevel] < minWeight) return;
    const mergedRaw = fields ? { ...bindings, ...fields } : bindings;
    const redacted = Object.keys(mergedRaw).length > 0
      ? (redactLogValue(mergedRaw) as Record<string, unknown>)
      : undefined;
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level: entryLevel,
      message,
      ...(redacted && Object.keys(redacted).length > 0 ? { fields: redacted } : {}),
    };

    if (sink) {
      sink(entry);
    }
    if (writeStderr) {
      process.stderr.write(`${formatLogLine(entry, format)}\n`);
    }
    if (filePath) {
      if (!dirEnsured) {
        mkdirSync(dirname(filePath), { recursive: true });
        dirEnsured = true;
      }
      appendFileSync(filePath, `${formatLogLine(entry, "json")}\n`, "utf8");
    }
  }

  function makeScoped(bindings: Record<string, unknown>): Logger {
    return {
      debug(message, fields) {
        emit("debug", message, fields, bindings);
      },
      info(message, fields) {
        emit("info", message, fields, bindings);
      },
      warn(message, fields) {
        emit("warn", message, fields, bindings);
      },
      error(message, fields) {
        emit("error", message, fields, bindings);
      },
      child(extraBindings) {
        const redactedExtra = redactLogValue(extraBindings) as Record<string, unknown>;
        return makeScoped({ ...bindings, ...redactedExtra });
      },
    };
  }

  return makeScoped(baseBindings);
}

/** Creates a logger configured from `LOG_LEVEL`, `LOG_FORMAT`, and `LOG_FILE` (silent when unset). */
export function createEnvLogger(env: NodeJS.ProcessEnv = process.env, bindings?: Record<string, unknown>): Logger {
  const config = readLogConfig(env);
  if (config.level === "silent") return noopLogger;
  return createLogger({
    level: config.level,
    format: config.format,
    filePath: config.filePath,
    bindings,
  });
}
