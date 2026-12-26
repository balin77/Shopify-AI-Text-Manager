/**
 * The ONLY way main-thread code gets foreign HTML / XML analysed, and the only
 * way the server runs DOMPurify (sanitising, richtext normalisation).
 *
 * Parsing runs in a small pool of worker threads shared by the whole process: a
 * document that cannot be analysed within the limit is stopped by terminating
 * its worker, while the app keeps serving everyone else. There is no fallback
 * to parsing on the main thread.
 *
 * Failures are a typed `HtmlAnalysisError`:
 *  - `timeout` / `memory` / `failed` — about THIS input;
 *  - `unavailable` — the worker could not be started (our fault, never the
 *    page's). A later call tries to start again.
 *
 * The memory limit only holds while the process is not started with
 * `--max-old-space-size`, which overrides a worker's own limit (the time limit
 * still applies). That is logged at the first start.
 *
 * The job clock starts when a job is SENT to a ready worker, not while it waits
 * in the queue or the worker boots (boot has its own limit). A timer that fires
 * after the main thread was busy waits one turn first, so an answer that already
 * arrived wins.
 *
 * Fairness, since all shops share the pool: at most ONE running job per `owner`,
 * and background jobs use at most `HTML_WORKER_POOL_SIZE - 1` workers, so an
 * interactive one always finds a slot. That reserved slot holds between shops;
 * one shop's own jobs run one after another, whatever their kind. Within these
 * rules interactive jobs go first, then first come, first served.
 */

import { Worker } from "node:worker_threads";
import path from "node:path";
import { logger } from "../../utils/logger.server";
import type { SitemapXml, StorefrontPageAnalysis } from "../../utils/html-analysis.js";
import type { InsertLinkResult, LinkMatch, TargetItem, TargetResourceType } from "../../utils/internal-links-html.js";

export type { SitemapXml, StorefrontPageAnalysis };

export const HTML_WORKER_POOL_SIZE = 3;
export const HTML_JOB_TIMEOUT_MS = 10_000;
const BOOT_TIMEOUT_MS = 30_000;
const IDLE_TERMINATE_MS = 60_000;
const MAX_OLD_GENERATION_MB = 256;
export type HtmlAnalysisFailure = "timeout" | "memory" | "failed" | "unavailable";

export class HtmlAnalysisError extends Error {
  constructor(
    readonly reason: HtmlAnalysisFailure,
    message: string,
  ) {
    super(message);
    this.name = "HtmlAnalysisError";
  }
}

export interface HtmlJobOptions {
  timeoutMs?: number;
  /** The shop (or domain) the job is for; at most one of its jobs runs at once. */
  owner?: string;
  /** Someone is waiting for the answer. Default: background. */
  interactive?: boolean;
  /** Receives the time the op took in the worker, without the queue time. */
  onTiming?: (ms: number) => void;
}

interface Job {
  id: number;
  op:
    | "analyzeStorefrontPage"
    | "parseSitemapXml"
    | "matchSource"
    | "insertLink"
    | "eligibleAnchorText"
    | "insertFirstCandidate"
    | "sanitizeHtmlValues"
    | "normalizeRichtextValues";
  input: unknown;
  timeoutMs: number;
  owner?: string;
  interactive: boolean;
  onTiming?: (ms: number) => void;
  resolve: (value: unknown) => void;
  reject: (err: HtmlAnalysisError) => void;
}

interface Slot {
  worker: Worker;
  ready: boolean;
  job: Job | null;
  bootTimer?: NodeJS.Timeout;
  jobTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  /** Removed from the pool; every later event of it is ignored. */
  gone: boolean;
}

interface PoolSettings {
  workerPath: string;
  bootTimeoutMs: number;
  idleMs: number;
  maxOldGenerationSizeMb: number;
}

/**
 * Resolved from the working directory: the built server is one bundle, so
 * `import.meta.url` does not point at the source tree (server.js runs from the
 * project root, as do dev and the tests).
 */
export function htmlWorkerPath(): string {
  return path.resolve(process.cwd(), "app/utils/html-analysis.worker.js");
}

function defaultSettings(): PoolSettings {
  return {
    workerPath: htmlWorkerPath(),
    bootTimeoutMs: BOOT_TIMEOUT_MS,
    idleMs: IDLE_TERMINATE_MS,
    maxOldGenerationSizeMb: MAX_OLD_GENERATION_MB,
  };
}

let settings = defaultSettings();
let slots: Slot[] = [];
let queue: Job[] = [];
let nextId = 1;
let spawnedCount = 0;
/** The one automatic new start attempt of this series of boot failures. */
let bootRetried = false;

/** Takes a slot out of the pool, terminates its worker and returns its job. */
function retire(slot: Slot): { job: Job | null; terminated: Promise<unknown> } {
  if (slot.gone) return { job: null, terminated: Promise.resolve() };
  slot.gone = true;
  clearTimeout(slot.bootTimer);
  clearTimeout(slot.jobTimer);
  clearTimeout(slot.idleTimer);
  const job = slot.job;
  slot.job = null;
  slots = slots.filter((s) => s !== slot);
  const terminated = slot.worker.terminate().catch(() => {});
  return { job, terminated };
}

function rejectQueued(detail: string): void {
  const waiting = queue;
  queue = [];
  for (const job of waiting) {
    job.reject(new HtmlAnalysisError("unavailable", `HTML worker could not be started: ${detail}`));
  }
}

/**
 * No worker is left after a start failed: one new attempt per series of
 * failures (a ready worker ends the series), then the waiting jobs are
 * rejected. Never an endless respawn — a later call tries again.
 */
function noWorkerLeft(detail: string): void {
  if (queue.length === 0) return;
  if (!bootRetried) {
    bootRetried = true;
    spawn();
    return;
  }
  rejectQueued(detail);
}

/** A worker that never became ready. A booting or ready sibling keeps the queue. */
function bootFailed(slot: Slot, detail: string): void {
  if (slot.gone) return;
  retire(slot);
  if (slots.length === 0) noWorkerLeft(detail);
}

/** A started worker failed (crash, memory limit, exit). */
function workerFailed(slot: Slot, reason: "memory" | "failed", detail: string): void {
  if (slot.gone) return;
  if (!slot.ready) {
    bootFailed(slot, detail);
    return;
  }
  const { job } = retire(slot);
  job?.reject(new HtmlAnalysisError(reason, detail));
  pump();
}

let warnedHeapFlag = false;

function spawn(): void {
  if (!warnedHeapFlag && /max[-_]old[-_]space[-_]size/.test(`${process.env.NODE_OPTIONS ?? ""} ${process.execArgv.join(" ")}`)) {
    warnedHeapFlag = true;
    logger.warn("[HtmlWorker] --max-old-space-size is set: the worker memory limit is not effective");
  }
  let worker: Worker;
  try {
    // `env: {}`: a thread that parses strangers' HTML needs none of our secrets.
    worker = new Worker(settings.workerPath, {
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: settings.maxOldGenerationSizeMb },
      name: "html-analysis",
    });
  } catch (err) {
    if (slots.length === 0) noWorkerLeft(err instanceof Error ? err.message : String(err));
    return;
  }
  spawnedCount += 1;
  const slot: Slot = { worker, ready: false, job: null, gone: false };
  slots.push(slot);
  slot.bootTimer = setTimeout(() => {
    // Let a "ready" that already arrived be delivered first.
    setImmediate(() => {
      if (!slot.ready) bootFailed(slot, "boot timeout");
    });
  }, settings.bootTimeoutMs);

  worker.on("message", (message: { ready?: boolean; id?: number; ok?: boolean; result?: unknown; error?: string; ms?: number }) => {
    if (slot.gone) return;
    if (message.ready) {
      slot.ready = true;
      bootRetried = false;
      clearTimeout(slot.bootTimer);
      pump();
      if (!slot.job) armIdle(slot);
      return;
    }
    const job = slot.job;
    if (!job || job.id !== message.id) return; // late answer of a finished job
    clearTimeout(slot.jobTimer);
    slot.job = null;
    if (typeof message.ms === "number") job.onTiming?.(message.ms);
    if (message.ok) job.resolve(message.result);
    else job.reject(new HtmlAnalysisError("failed", message.error || "analysis failed"));
    pump();
    if (!slot.job && !slot.gone) armIdle(slot);
  });
  worker.on("error", (err: Error & { code?: string }) => {
    const reason = err.code === "ERR_WORKER_OUT_OF_MEMORY" ? "memory" : "failed";
    workerFailed(slot, reason, err.message);
  });
  worker.on("messageerror", (err: Error) => workerFailed(slot, "failed", err.message));
  worker.on("exit", (code) => workerFailed(slot, "failed", `worker exited with code ${code}`));
  // Never keeps the process alive; pending jobs hold their own timers. After the
  // listeners, since adding a "message" listener refs the port again.
  worker.unref();
}

function armIdle(slot: Slot): void {
  clearTimeout(slot.idleTimer);
  slot.idleTimer = setTimeout(() => {
    if (!slot.job) retire(slot);
  }, settings.idleMs);
  slot.idleTimer.unref();
}

function assign(slot: Slot, job: Job): void {
  clearTimeout(slot.idleTimer);
  slot.job = job;
  slot.jobTimer = setTimeout(() => {
    // The main thread may have been busy while the answer arrived: its message
    // is delivered before this runs.
    setImmediate(() => {
      if (slot.gone || slot.job !== job) return;
      retire(slot);
      job.reject(new HtmlAnalysisError("timeout", `analysis exceeded ${job.timeoutMs} ms`));
      pump();
    });
  }, job.timeoutMs);
  try {
    slot.worker.postMessage({ id: job.id, op: job.op, input: job.input });
  } catch (err) {
    clearTimeout(slot.jobTimer);
    slot.job = null;
    job.reject(new HtmlAnalysisError("failed", err instanceof Error ? err.message : String(err)));
  }
}

/** The owners and the number of background jobs of what is running. */
function runningLoad(): { owners: Set<string>; background: number } {
  const owners = new Set<string>();
  let background = 0;
  for (const slot of slots) {
    if (!slot.job) continue;
    if (slot.job.owner !== undefined) owners.add(slot.job.owner);
    if (!slot.job.interactive) background += 1;
  }
  return { owners, background };
}

/** Takes one job into the load if the fairness rules let it run beside it. */
function admit(job: Job, load: { owners: Set<string>; background: number }): boolean {
  if (job.owner !== undefined && load.owners.has(job.owner)) return false;
  if (!job.interactive) {
    if (load.background >= HTML_WORKER_POOL_SIZE - 1) return false;
    load.background += 1;
  }
  if (job.owner !== undefined) load.owners.add(job.owner);
  return true;
}

function pump(): void {
  for (const slot of [...slots]) {
    if (!slot.ready || slot.job || slot.gone) continue;
    const load = runningLoad();
    const startable = (job: Job) => admit(job, { owners: new Set(load.owners), background: load.background });
    let index = queue.findIndex((job) => job.interactive && startable(job));
    if (index === -1) index = queue.findIndex(startable);
    if (index === -1) continue;
    assign(slot, queue.splice(index, 1)[0]);
  }
  // Lazy: a worker is only started for a job that could run now.
  const load = runningLoad();
  let waiting = 0;
  for (const job of queue) {
    if (admit(job, load)) waiting += 1;
  }
  let booting = slots.filter((s) => !s.ready).length;
  while (waiting > booting && slots.length < HTML_WORKER_POOL_SIZE) {
    const before = spawnedCount;
    spawn();
    if (spawnedCount === before) break;
    booting += 1;
  }
}

function run<T>(op: Job["op"], input: unknown, opts: HtmlJobOptions | undefined): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    queue.push({
      id: nextId++,
      op,
      input,
      timeoutMs: opts?.timeoutMs ?? HTML_JOB_TIMEOUT_MS,
      owner: opts?.owner,
      interactive: opts?.interactive ?? false,
      onTiming: opts?.onTiming,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    pump();
  });
}

export function analyzeStorefrontPageInWorker(
  html: string,
  opts?: HtmlJobOptions,
): Promise<StorefrontPageAnalysis> {
  return run("analyzeStorefrontPage", html, opts);
}

export function parseSitemapXmlInWorker(xml: string, opts?: HtmlJobOptions): Promise<SitemapXml> {
  return run("parseSitemapXml", xml, opts);
}

export function matchSourceInWorker(
  html: string,
  targets: TargetItem[],
  exclude: { resourceType: string; resourceId: string },
  opts?: HtmlJobOptions,
): Promise<LinkMatch[]> {
  return run("matchSource", { html, targets, exclude }, opts);
}

export function insertLinkInWorker(
  html: string,
  anchorText: string,
  href: string,
  opts?: HtmlJobOptions,
): Promise<InsertLinkResult> {
  return run("insertLink", { html, anchorText, href }, opts);
}

export function eligibleAnchorTextInWorker(html: string, opts?: HtmlJobOptions): Promise<string> {
  return run("eligibleAnchorText", { html }, opts);
}

export function insertFirstCandidateInWorker(
  input: {
    html: string;
    targetType: TargetResourceType;
    knownHandles: string[];
    href: string;
    candidates: string[];
  },
  opts?: HtmlJobOptions,
): Promise<string | null> {
  return run("insertFirstCandidate", input, opts);
}

/** A job for a list of values; no worker for a list with nothing in it. */
function runOnValues(
  op: "sanitizeHtmlValues" | "normalizeRichtextValues",
  values: string[],
  opts: HtmlJobOptions | undefined,
): Promise<string[]> {
  if (values.every((value) => !value)) return Promise.resolve(values.map(() => ""));
  return run(op, { values }, opts);
}

export function sanitizeHtmlValuesInWorker(values: string[], opts?: HtmlJobOptions): Promise<string[]> {
  return runOnValues("sanitizeHtmlValues", values, opts);
}

export function normalizeRichtextValuesInWorker(values: string[], opts?: HtmlJobOptions): Promise<string[]> {
  return runOnValues("normalizeRichtextValues", values, opts);
}

/** Terminates every worker and rejects what is waiting (tests, shutdown). */
export async function terminateHtmlWorkers(): Promise<void> {
  const waiting = queue;
  queue = [];
  const stopped = [...slots].map((slot) => retire(slot));
  for (const job of [...waiting, ...stopped.map((s) => s.job)]) {
    job?.reject(new HtmlAnalysisError("failed", "HTML worker pool was shut down"));
  }
  await Promise.all(stopped.map((s) => s.terminated));
}

/** Tests only: what the live workers were started with, and how many are ready. */
export function htmlWorkerDetails(): { ready: number; resourceLimits: Worker["resourceLimits"][] } {
  return {
    ready: slots.filter((s) => s.ready).length,
    resourceLimits: slots.map((s) => s.worker.resourceLimits),
  };
}

/** Tests only: replaces pool settings (no argument restores the defaults). */
export async function configureHtmlWorkersForTests(overrides?: Partial<PoolSettings>): Promise<void> {
  await terminateHtmlWorkers();
  settings = { ...defaultSettings(), ...overrides };
  spawnedCount = 0;
  bootRetried = false;
}

export function htmlWorkerStats(): { live: number; spawned: number; queued: number } {
  return { live: slots.length, spawned: spawnedCount, queued: queue.length };
}
