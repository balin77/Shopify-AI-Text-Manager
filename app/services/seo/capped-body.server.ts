/**
 * Reading a foreign RESPONSE body with a size cap and two clocks. Used by the
 * crawl, the sitemap section and the AI-discovery files (robots.txt, llms.txt,
 * agents.md) of the AEO section.
 */

/**
 * How long a response BODY may go WITHOUT delivering a byte, armed once the
 * headers are in. Same order as the request timeout: this is the second half of
 * one request.
 *
 * Idle, not total, and the distinction is the whole point. The failure this
 * guards is a host that sends headers and then falls silent — no bytes, ever.
 * A total budget would also cut off a page that is arriving steadily but
 * slowly and report it as unreachable, which is a healthy page turned into a
 * broken-link finding: exactly the class of false positive the rest of this
 * report filters out.
 */
export const BODY_READ_TIMEOUT_MS = 10_000;
/**
 * Ceiling on the whole body read regardless of progress. The idle timer alone
 * cannot bound a trickle (a byte every nine seconds resets it forever), and
 * this must not be able to hold one of only a few crawl slots indefinitely —
 * the hang it exists to prevent. Generous on purpose: at the 2 MB body cap this
 * is under 35 KB/s, slower than any storefront CDN serves.
 */
export const BODY_READ_TOTAL_MS = 60_000;
/** Race marker for that deadline — a symbol, so it can never be confused with a
 *  legitimate `ReadableStreamReadResult` or with a body that read as `""`. */
const TIMED_OUT = Symbol("body-read-timeout");

/** The two clocks a body read runs against — see BODY_READ_TIMEOUT_MS. Passed
 *  as one value so the fetch layer threads a budget, not a pair of numbers. */
export interface BodyReadBudget {
  /** Longest gap between two chunks. */
  idleMs: number;
  /** Ceiling on the whole read regardless of progress. */
  totalMs: number;
}

const DEFAULT_BODY_READ_BUDGET: BodyReadBudget = {
  idleMs: BODY_READ_TIMEOUT_MS,
  totalMs: BODY_READ_TOTAL_MS,
};

export interface CappedBodyText {
  text: string;
  /** The body went on past `maxBytes`; `text` is only its beginning. */
  truncated: boolean;
}

/**
 * Read a response body, capped at `maxBytes`.
 *
 * Returns `null` when the read FAILED — a stalled connection, an abort from
 * the request timeout, a decode error. That is deliberately not the same value
 * as `""`: a partial body is worse than no body here, because a `<head>` cut
 * halfway through parses cleanly and reports a page as missing its canonical
 * or its title. The caller turns a null into the same status-0 outcome a
 * network error produces, which the retry already covers.
 */
export async function readResponseCapped(
  res: Response,
  maxBytes: number,
  /**
   * The request's abort controller, aborted when the deadline below expires so
   * the connection is actually torn down rather than left downloading into a
   * body nobody will read.
   */
  controller?: AbortController,
  budget: BodyReadBudget = DEFAULT_BODY_READ_BUDGET,
): Promise<CappedBodyText | null> {
  // The deadline is enforced HERE rather than left to the abort alone: whether
  // an abort errors an already-returned body stream is up to the fetch
  // implementation, and this must free the worker either way — two stalled
  // bodies is a crawl that stops making progress at all.
  let expired = false;
  let fire: () => void = () => {};
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    fire = () => {
      expired = true;
      resolve(TIMED_OUT);
    };
  });
  // Two clocks: `idle` is re-armed by every chunk that arrives, `total` never
  // is. A steadily-arriving large page trips neither; a silent one trips the
  // first; a trickle that would reset the first forever trips the second.
  let idle = setTimeout(fire, budget.idleMs);
  const total = setTimeout(fire, budget.totalMs);
  const rearmIdle = () => {
    clearTimeout(idle);
    idle = setTimeout(fire, budget.idleMs);
  };
  const clearClocks = () => {
    clearTimeout(idle);
    clearTimeout(total);
  };
  const giveUp = () => {
    controller?.abort();
    return null;
  };

  const reader = res.body?.getReader?.();
  // No readable stream (a mocked or non-standard fetch): one buffered read,
  // under the same deadline — an unbounded `text()` is the stall this guards.
  if (!reader) {
    try {
      const text = await Promise.race([res.text().catch(() => null), deadline]);
      if (text === TIMED_OUT || expired) return giveUp();
      if (text === null) return null;
      return text.length > maxBytes
        ? { text: text.slice(0, maxBytes), truncated: true }
        : { text, truncated: false };
    } finally {
      clearClocks();
    }
  }

  const decoder = new TextDecoder();
  let received = 0;
  let out = "";
  let truncated = false;
  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const read = reader.read();
      // The losing side of the race is abandoned, and it rejects as soon as the
      // abort below lands — with nothing attached that surfaces as an
      // unhandledRejection from a read nobody is waiting for any more.
      read.catch(() => {});
      const next = await Promise.race([read, deadline]);
      if (next === TIMED_OUT || expired) return giveUp();
      if (next.done) break;
      // Progress: the connection is alive, so the idle clock starts over.
      rearmIdle();
      received += next.value.byteLength;
      out += decoder.decode(next.value, { stream: true });
      if (received > maxBytes) {
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          /* best-effort */
        }
        break;
      }
    }
  } catch {
    // Uncaught, this would reject all the way out of the crawl's page task,
    // whose promise nothing catches: the page would be dropped without a record.
    return null;
  } finally {
    clearClocks();
    // Tear the stream down too: the abort in `giveUp` closes the connection,
    // this releases the reader we walked away from.
    if (expired) reader.cancel().catch(() => {});
  }
  return { text: out, truncated };
}
