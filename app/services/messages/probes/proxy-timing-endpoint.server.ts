/**
 * Storefront side of the app proxy timing probe (M1), dev build only. Reached
 * ONLY from the dynamic-translations proxy loader AFTER the proxy signature was
 * verified; the environment check is repeated here because that route is public.
 *
 * server.js runs compression(). Measured: chunks still arrive one by one there,
 * because the React Router writer calls res.flush() after each. The responses
 * say `no-transform` anyway so that zlib is not part of what is measured.
 */
import {
  clampInt,
  MAX_CHUNKS,
  MAX_CONCURRENT,
  MAX_DELAY_MS,
  MAX_GAP_MS,
  PROBE_COOKIE,
  type EchoAnswer,
} from "./proxy-timing-probe.shared";

const HEADERS = { "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" };
const CHUNK_BYTES = 2048;

let active = 0;

export function activeProbeRequests(): number {
  return active;
}

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...HEADERS, "Content-Type": "application/json" } });
}

/** One release per acquired slot, however the request ends. */
function slot(): (() => void) | null {
  if (active >= MAX_CONCURRENT) return null;
  active++;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      active--;
    }
  };
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** Header NAMES and parameter NAMES only: never a signature, ip or cookie value. */
export function echoOf(request: Request): EchoAnswer {
  const url = new URL(request.url);
  const cookie = request.headers.get("cookie");
  return {
    headerNames: [...request.headers.keys()].sort(),
    cookieArrived: cookie !== null,
    probeCookieArrived: !!cookie && cookie.split(";").some((c) => c.trim().startsWith(`${PROBE_COOKIE}=`)),
    queryNames: [...new Set(url.searchParams.keys())].sort(),
    pathPrefix: url.searchParams.get("path_prefix"),
  };
}

export async function handleProxyTimingProbe(request: Request): Promise<Response> {
  if (process.env.APP_ENV !== "development") return reply({ error: "dev only" }, 403);
  // A HEAD body is never read, so a stream would hold its slot for ever.
  if (request.method === "HEAD") return new Response(null, { headers: HEADERS });
  const release = slot();
  if (!release) return reply({ error: "too many probe requests" }, 429);

  const params = new URL(request.url).searchParams;
  const mode = params.get("mode");

  if (mode === "stream") {
    const chunks = clampInt(params.get("chunks"), 1, MAX_CHUNKS, 6);
    const gap = clampInt(params.get("gap"), 0, MAX_GAP_MS, 1000);
    const encoder = new TextEncoder();
    const cancelled = new AbortController();
    const stop = () => cancelled.abort();
    request.signal.addEventListener("abort", stop);
    const finish = () => {
      request.signal.removeEventListener("abort", stop);
      release();
    };
    // An abort must free the slot even if the stream is never read again.
    cancelled.signal.addEventListener("abort", finish);
    if (request.signal.aborted) stop();
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (index > 0) await wait(gap, cancelled.signal);
        if (cancelled.signal.aborted) return controller.close();
        const head = `chunk=${index + 1}/${chunks} serverMs=${Date.now()} `;
        controller.enqueue(encoder.encode(head.padEnd(CHUNK_BYTES - 1, ".") + "\n"));
        if (++index >= chunks) {
          controller.close();
          finish();
        }
      },
      cancel: stop,
    });
    return new Response(stream, { headers: { ...HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
  }

  try {
    if (mode === "delay") {
      const ms = clampInt(params.get("ms"), 0, MAX_DELAY_MS, 0);
      await wait(ms, request.signal);
      return reply({ ok: true, waitedMs: ms });
    }
    if (mode === "echo") return reply({ ok: true, echo: echoOf(request) });
    return reply({ error: "unknown mode" }, 400);
  } finally {
    release();
  }
}
