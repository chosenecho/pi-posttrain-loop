import http from "node:http";
import https from "node:https";
import { throwIfAborted } from "./cancellation.js";
import { PublicError } from "./public-error.js";
import { beginRequest } from "./usage.js";

export interface RawHttpResponse {
  status: number;
  contentType: string;
  bodyText: string;
  retryAfter?: string;
}

/**
 * Uses `node:http` / `node:https` directly when no custom `fetchFn` is injected so long-running
 * non-streaming micro-batched inference servers are not aborted by undici's hard-coded 300s headersTimeout.
 */
function postJsonViaNodeHttp(
  endpoint: string,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
): Promise<RawHttpResponse> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint);
    const transport = url.protocol === "https:" ? https : http;
    const payload = Buffer.from(body, "utf8");
    let response: RawHttpResponse | undefined;
    let failure: unknown;
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: { ...headers, "content-length": String(payload.byteLength) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
        res.on("error", (error) => {
          failure ??= error;
          req.destroy(error);
        });
        res.on("end", () => {
          const ctHeader = res.headers["content-type"];
          const retryAfterHeader = res.headers["retry-after"];
          response = {
            status: res.statusCode ?? 0,
            contentType: Array.isArray(ctHeader) ? ctHeader.join(", ") : (ctHeader ?? ""),
            bodyText: Buffer.concat(chunks).toString("utf8"),
            retryAfter: Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader,
          };
        });
      },
    );
    const onAbort = () => {
      try {
        throwIfAborted(signal);
      } catch (error) {
        failure = error;
      }
      req.destroy(failure instanceof Error ? failure : new PublicError("operation_aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (error) => {
      failure ??= error;
    });
    // Settle only after the actual request closes, including abort and response stream errors.
    req.once("close", () => {
      signal.removeEventListener("abort", onAbort);
      try {
        throwIfAborted(signal);
      } catch (error) {
        failure = error;
      }
      if (failure !== undefined) reject(failure);
      else if (response) resolve(response);
      else reject(new PublicError("candidate_request_failed"));
    });
    if (signal.aborted) onAbort();
    else req.end(payload);
  });
}

export async function requestChat(
  endpoint: string,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
  role: string,
  model: string,
  queueMs: number,
  fetchFn?: typeof fetch,
) {
  throwIfAborted(signal);
  const finish = beginRequest(role, model, queueMs);
  let raw: RawHttpResponse | undefined;
  let parsed: unknown;
  try {
    if (fetchFn) {
      const res = await fetchFn(endpoint, { method: "POST", headers, body, signal, redirect: "manual" });
      raw = {
        status: res.status,
        contentType: res.headers.get("content-type") ?? "",
        bodyText: await res.text(),
        retryAfter: res.headers.get("retry-after") ?? undefined,
      };
    } else {
      raw = await postJsonViaNodeHttp(endpoint, headers, body, signal);
    }
    try {
      parsed = JSON.parse(raw.bodyText);
    } catch {
      /* HTTP status takes precedence. */
    }
    return { ...raw, parsed };
  } finally {
    finish?.(raw?.status, (parsed as { usage?: unknown } | null)?.usage);
  }
}
