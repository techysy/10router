// Idle-read guard for upstream SSE that is being buffered into a non-streaming
// reply. While a client asked for JSON, an upstream that stalls mid-stream used
// to hang the aggregation forever; with this, every chunk resets a fresh idle
// window and a stalled read rejects with ResponsesJsonIdleTimeoutError. The
// caller turns that into a routable 504 so combos/accounts fall back.
// Default 120s between chunks; env override RESPONSES_JSON_IDLE_TIMEOUT_MS.
export const RESPONSES_JSON_IDLE_TIMEOUT_MS = (() => {
  const raw = process.env.RESPONSES_JSON_IDLE_TIMEOUT_MS;
  const n = raw == null || raw === "" ? NaN : parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 120 * 1000;
})();

export class ResponsesJsonIdleTimeoutError extends Error {
  constructor() {
    super("Upstream Responses stream stalled while preparing the JSON reply");
    this.name = "ResponsesJsonIdleTimeoutError";
  }
}

/**
 * Read one chunk with an idle deadline. Each chunk starts a fresh window; a
 * stream that keeps sending never trips. On timeout, cancel the reader (its
 * cancellation may itself hang, hence the catch) and release the lock so the
 * caller's finally-release stays a no-op instead of throwing.
 */
export async function readWithIdleTimeout(reader, idleMs = RESPONSES_JSON_IDLE_TIMEOUT_MS) {
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new ResponsesJsonIdleTimeoutError();
        reject(error);
        // Cancellation settles the pending read; if the underlying cancel stalls
        // the deadline above has already rejected, so nothing waits on it.
        reader.cancel(error).catch(() => {});
      }, idleMs);
    });
    return await Promise.race([reader.read(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
