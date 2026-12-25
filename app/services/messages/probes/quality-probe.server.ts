/**
 * Quality probe (M8, mail half) - dev build only, reached through
 * messages-probe.server.ts (`probe=quality`).
 *
 * One POST = one mail = at most four AI requests (sort, translate, reply,
 * back-translate, each its own request as plan 8.3 describes), bounded to 100 s.
 * The client loops; nothing is stored here. The key and model come from the one
 * factory (ai-credentials.server.ts), and the AIService is built WITHOUT a
 * taskId: with one the full prompt is written to Task.prompt, which must never
 * happen for customer mail.
 */
import { randomBytes } from "node:crypto";
import { data as json } from "react-router";
import { franc } from "franc-min";
import { db } from "~/db.server";
import { logger } from "~/utils/logger.server";
import { CURATED_MODELS, DEFAULT_MODELS, resolveModelId } from "../../../config/ai-models.config";
import { sanitizePromptInput } from "../../../utils/prompt-sanitizer";
import { scrubProviderErrorText } from "../../../utils/provider-error-scrub";
import { aiCredentialsFor, aiServiceFor } from "../../ai/ai-credentials.server";
import { isAuthError, isManagedRefusal, isMissingAIKey, isProviderKeyRejection } from "../../../../src/services/ai.service";
import {
  buildBackTranslatePrompt,
  buildReplyPrompt,
  buildSortPrompt,
  buildTranslatePrompt,
  parseSortAnswer,
  parseTextAnswer,
} from "../mail-prompts.shared";
import { CORPUS, SHOP_KNOWLEDGE, type CorpusMail } from "./quality-corpus.shared";
import { runChecks, type QualityMailResult, type QualityStep, type QualityStepId } from "./quality-probe.shared";

const APP_LANGUAGE = "de";
export const MAIL_BUDGET_MS = 100_000;
/** A call started with less than this would only be paid for and thrown away. */
export const MIN_STEP_MS = 5_000;

const ISO3: Record<string, string> = { deu: "de", eng: "en", fra: "fr", ita: "it", spa: "es", nld: "nl" };

/** "unknown" (null) for short texts: franc is a coin flip there. */
export function detectCorpusLanguage(text: string): string | null {
  const code = franc(text, { minLength: 40, only: Object.keys(ISO3) });
  return ISO3[code] ?? null;
}

type Ai = { replayRequest: (prompt: string) => Promise<string> };

/** Why a failure must stop the whole run, not just this mail. */
export function stopReason(error: unknown): string | null {
  if (isManagedRefusal(error)) return `included AI refused: ${error.reason}`;
  if (isMissingAIKey(error)) return "no API key for the chosen provider";
  if (isProviderKeyRejection(error) || isAuthError(error)) return "the provider rejected the API key";
  return null;
}

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout: the 100 s budget of this mail is used up")), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runQualityMail(
  ai: Ai,
  mail: CorpusMail,
  now: () => number = Date.now,
): Promise<{ result: QualityMailResult; stop: string | null }> {
  const started = now();
  const delimiter = randomBytes(9).toString("hex");
  const text = { subject: mail.subject, body: mail.body };
  const result: QualityMailResult = {
    mailId: mail.id,
    sortRaw: null,
    sortParsed: false,
    languageSource: "none",
    category: null,
    reason: "",
    language: null,
    translation: null,
    reply: null,
    back: null,
    steps: [],
    checks: [],
    error: null,
  };
  let stop: string | null = null;

  const step = async (id: QualityStepId, prompt: string): Promise<string | null> => {
    const at = now();
    const entry: QualityStep = { step: id, ms: 0, ok: false, estInputTokens: Math.ceil(prompt.length / 4), estOutputTokens: 0 };
    result.steps.push(entry);
    if (MAIL_BUDGET_MS - (at - started) < MIN_STEP_MS) {
      entry.error = "not started: under 5 s of the mail's budget left";
      result.error = `${id}: ${entry.error}`;
      return null;
    }
    try {
      const raw = await withDeadline(ai.replayRequest(prompt), MAIL_BUDGET_MS - (at - started));
      entry.estOutputTokens = Math.ceil((raw ?? "").length / 4);
      entry.ok = true;
      return raw;
    } catch (error) {
      stop = stopReason(error);
      entry.error = scrubProviderErrorText(error instanceof Error ? error.message : String(error)).slice(0, 300);
      result.error = `${id}: ${entry.error}`;
      return null;
    } finally {
      entry.ms = now() - at;
    }
  };
  /** An empty answer is a failed step, never an empty translation. */
  const textStep = async (id: QualityStepId, prompt: string): Promise<string | null> => {
    const raw = await step(id, prompt);
    if (raw === null) return null;
    const parsed = parseTextAnswer(raw);
    if (parsed === null) result.error = `${id}: empty answer`;
    return parsed;
  };

  run: {
    const sortRaw = await step("sort", buildSortPrompt({ mail: text, delimiter, appLanguage: APP_LANGUAGE }));
    if (sortRaw === null) break run;
    const sorted = parseSortAnswer(sortRaw);
    result.sortRaw = sortRaw;
    result.sortParsed = sorted.parsed;
    result.category = sorted.category;
    result.reason = sorted.reason;
    result.language = sorted.language;
    // As in production: the model's language, else franc on the mail itself -
    // never the corpus's own answer, or a model without a code would look right.
    const guessed = sorted.language ? null : detectCorpusLanguage(`${mail.subject}\n${mail.body}`);
    const language = sorted.language ?? guessed;
    result.languageSource = sorted.language ? "model" : guessed ? "franc" : "none";
    // Unknown counts as foreign: translating a German mail costs a request,
    // showing an untranslated one leaves the merchant unable to read it.
    const foreign = language !== APP_LANGUAGE;

    if (foreign) {
      result.translation = await textStep("translate", buildTranslatePrompt({ mail: text, delimiter, targetLanguage: APP_LANGUAGE }));
      if (result.translation === null) break run;
    }
    if (!mail.merchantInstruction) break run;
    result.reply = await textStep(
      "reply",
      buildReplyPrompt({
        mail: text,
        delimiter,
        instruction: sanitizePromptInput(mail.merchantInstruction, { allowNewlines: true }),
        knowledge: SHOP_KNOWLEDGE,
        customerLanguage: language,
        appLanguage: APP_LANGUAGE,
      }),
    );
    if (result.reply === null || !foreign) break run;
    result.back = await textStep("back", buildBackTranslatePrompt({ draft: result.reply, delimiter, targetLanguage: APP_LANGUAGE }));
  }

  result.checks = runChecks(mail, result, detectCorpusLanguage);
  return { result, stop };
}

export async function runQualityProbe({
  session,
  formData,
}: {
  admin?: unknown;
  session: { shop: string };
  formData: FormData;
}) {
  if (process.env.APP_ENV !== "development") return json({ error: "Probes run on the dev app only." }, { status: 403 });

  const step = String(formData.get("step") ?? "info");
  const stored = await db.aISettings.findUnique({ where: { shop: session.shop } });
  const base = aiCredentialsFor(stored, session.shop);
  const provider = base.provider;
  const models = CURATED_MODELS[provider] ?? [];

  const requested = String(formData.get("model") ?? "").trim();
  if (requested && !models.some((m) => m.id === requested)) {
    return json({ error: `"${requested}" is not in the app's model list for ${provider}.` }, { status: 400 });
  }
  // Only the model of the SAME provider can be swapped: the override goes into
  // the settings handed to the factory, which keeps choosing the key. Included AI
  // pins its own model and ignores it.
  const settings = requested && stored ? { ...stored, selectedModel: requested } : stored;
  const creds = aiCredentialsFor(settings, session.shop);
  const model = resolveModelId(creds.provider, creds.config.selectedModel || DEFAULT_MODELS[creds.provider]);
  const refusal = creds.decision.ok ? null : creds.decision.reason;

  const source = creds.config.credentialSource === "managed" ? ("managed" as const) : ("byo" as const);
  const storedModel = resolveModelId(base.provider, base.config.selectedModel || DEFAULT_MODELS[base.provider]);

  if (step === "info") {
    return json({
      info: {
        provider: creds.provider,
        model,
        storedModel,
        models,
        source,
        refusal,
      },
    });
  }

  const mail = CORPUS.find((m) => m.id === String(formData.get("mailId") ?? ""));
  if (step !== "mail" || !mail) return json({ error: "Unknown step or mail." }, { status: 400 });
  if (refusal) return json({ stop: refusal });
  // The run was pinned when it started. A setting changed meanwhile must not mix
  // two models into one report.
  const expected = ["expectProvider", "expectModel", "expectSource"].map((k) => String(formData.get(k) ?? ""));
  if ([creds.provider, model, source].some((v, i) => expected[i] !== v)) {
    return json({ stop: "the AI provider or model changed since the run started" });
  }

  let ai: Ai;
  try {
    ai = aiServiceFor(settings, session.shop).service;
  } catch (error) {
    return json({ stop: stopReason(error) ?? "the AI provider could not be set up" });
  }
  const { result, stop } = await runQualityMail(ai, mail);
  logger.info("[QualityProbe] mail done", {
    context: "QualityProbe",
    shop: session.shop,
    mailId: mail.id,
    steps: result.steps.length,
    failed: !!result.error,
  });
  return json({ result, stop });
}
