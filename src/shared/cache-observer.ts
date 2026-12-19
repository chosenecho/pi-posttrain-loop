// Pi normalizes absent cache counters to 0. Observe only field presence before
// normalization, forwarding the identical bytes without buffering the response.
export function observeCache(response: Response, reported: () => void) {
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get("content-type")?.includes("text/event-stream")
  )
    return response;
  const decoder = new TextDecoder();
  let tail = "",
    skipped = false;
  function line(s: string) {
    if (!s.startsWith("data:") || !s.includes("usage")) return;
    try {
      const u = JSON.parse(s.slice(5))?.usage;
      const count =
        u?.prompt_tokens_details?.cached_tokens ??
        u?.prompt_cache_hit_tokens ??
        u?.cached_tokens;
      if (Number.isSafeInteger(count) && count >= 0) reported();
    } catch {
      /* malformed events remain the SDK's responsibility */
    }
  }
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const parts = (tail + decoder.decode(chunk, { stream: true })).split(
          "\n",
        );
        tail = parts.pop()!;
        for (const part of parts) {
          if (!skipped) line(part);
          skipped = false;
        }
        if (tail.length > 65536) {
          tail = "";
          skipped = true;
        }
        controller.enqueue(chunk);
      },
      flush() {
        if (!skipped) line(tail + decoder.decode());
      },
    }),
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
