/**
 * Where an editor's plain-`fetch` save goes, and how its answer is read.
 *
 * Two editor paths save with a plain `fetch` instead of a fetcher, because
 * they fire one request per locale at once ("copy to all languages" for a
 * field and for an alt text). They used to post to `window.location.pathname`
 * -- the PAGE route. React Router answers a plain POST to a page route by
 * running the action AND rendering the whole document, so every locale cost a
 * full page render, and the answer was HTML: nobody could tell a failed save
 * from a successful one, and the merchant was told "copied" either way.
 *
 * `/api/content-editor-action` (api.content-editor-action.tsx) runs the SAME
 * page action and answers with its JSON. Import-free, because the hooks pull
 * it into the client bundle and the route into the server graph -- one list
 * for both, so a page the route knows is exactly a page the client sends.
 */

import { PLAN_REFUSED, isPlanRefusal, saveAnswerFailed } from "./per-locale-saves.shared";
// Import-free leaf too; sends the session token and retries one auth bounce.
import { appFetch } from "../../utils/app-fetch";
import { stripTrailingSlashes } from "../../utils/text-bounds.js";

export const CONTENT_EDITOR_ACTION_ENDPOINT = "/api/content-editor-action";

/** The action every listed page accepts: the per-locale copy saves send it. */
export const CONTENT_EDITOR_FETCH_ACTION = "updateContent";

/**
 * The extra actions a page's plain-`fetch` callers send, by page. Everything
 * else is refused, so this door never becomes a way to the rest of a page's
 * actions. The product editor's option / option-value / metafield translations
 * run several at once and each needs its own lifecycle, so they fetch too.
 */
export const CONTENT_EDITOR_EXTRA_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  "/app/products": [
    "translateSubResources",
    "translateSubResourceToAllLocales",
    "saveSubResourceTranslations",
    // The options & metafields card's primary Save. It runs through the module-
    // scope save queue (plain fetch), not the page fetcher, so that a queued
    // save survives the merchant leaving the page. The page's own action is the
    // one that runs it: same auth, plan gate and handler as the fetcher path.
    "savePrimarySubResources",
    // "Images per language" card: load / set / remove one replacement.
    "localizedMediaLoad",
    "localizedMediaSet",
    "localizedMediaRemove",
  ],
};

/**
 * Actions every listed page's editor sends through this door. "Translate all"
 * (every language, or one) runs for seconds to minutes; on the editor's ONE
 * fetcher it held every save behind it, so a "clear all" pressed in another
 * language meanwhile sat queued with the save bar up and every switch asking
 * about it until the AI had finished. As its own request it waits for nothing
 * and nothing waits for it.
 */
export const CONTENT_EDITOR_EVERY_PAGE_ACTIONS: readonly string[] = ["translateAll", "translateAllForLocale"];

/** Whether `action` may be posted for `page` through this door. */
export function contentEditorActionAllowed(page: string, action: string): boolean {
  return (
    action === CONTENT_EDITOR_FETCH_ACTION ||
    CONTENT_EDITOR_EVERY_PAGE_ACTIONS.includes(action) ||
    (CONTENT_EDITOR_EXTRA_ACTIONS[page] ?? []).includes(action)
  );
}

/** Every page whose editor saves with a plain fetch. */
export const CONTENT_EDITOR_ACTION_PAGES = [
  "/app/products",
  "/app/collections",
  "/app/pages",
  "/app/blog",
  "/app/policies",
  "/app/metaobjects",
  "/app/cookie-banner",
  "/app/templates",
  "/app/delivery",
  "/app/selling-plans",
  "/app/system",
  "/app/online-store-extras",
  "/app/shop-metadata",
  "/app/theme-app-embeds",
  "/app/theme-section-groups",
  "/app/theme-settings",
  "/app/theme-standard",
  "/app/theme-static-sections",
] as const;

export type ContentEditorActionPage = (typeof CONTENT_EDITOR_ACTION_PAGES)[number];

/** The page path without a trailing slash, or null for a page not listed. */
export function contentEditorActionPage(pathname: string): ContentEditorActionPage | null {
  const normalized = pathname.length > 1 ? stripTrailingSlashes(pathname) : pathname;
  return (CONTENT_EDITOR_ACTION_PAGES as readonly string[]).includes(normalized)
    ? (normalized as ContentEditorActionPage)
    : null;
}

/**
 * Names the page whose action a plain-`fetch` request to the door should run
 * (`_page`: the page's path plus its query), for callers that post themselves.
 */
export function setContentEditorPage(
  formData: FormData,
  page: ContentEditorActionPage,
  search = typeof window !== "undefined" ? window.location.search : "",
): FormData {
  formData.set("_page", `${page}${search}`);
  return formData;
}

/**
 * Posts one editor save and says whether it landed.
 *
 * `true` / `false` when the answer could be read (`PLAN_REFUSED` for the
 * plan gate's 403); `null` when it cannot be
 * known -- a page this list does not name goes to its own route as before,
 * whose HTML answer says nothing, and a caller must not report THAT as a
 * failure. The page's own path and query travel along so the action runs on
 * the URL it would have seen.
 */
export async function postContentEditorSave(
  formData: FormData,
  location: { pathname: string; search: string } = window.location,
): Promise<boolean | null | typeof PLAN_REFUSED> {
  const page = contentEditorActionPage(location.pathname);
  if (!page) {
    try {
      await fetch(location.pathname, { method: "POST", body: formData });
    } catch {
      // Unknowable either way; see the doc comment.
    }
    return null;
  }
  formData.set("_page", `${page}${location.search}`);
  try {
    const response = await appFetch(CONTENT_EDITOR_ACTION_ENDPOINT, { method: "POST", body: formData });
    if (!response.ok) return (await isPlanRefusal(response)) ? PLAN_REFUSED : false;
    // A save can answer `success: true` and still name what it refused
    // (`failedAltTextIndices`): that is a failure for the caller too.
    const body = await response.json().catch(() => null);
    return !saveAnswerFailed(body);
  } catch {
    return false;
  }
}
