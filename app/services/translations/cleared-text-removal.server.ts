/**
 * A text CLEARED outside the app: the one case in which the external entrances
 * (an image's alt, an option / option value / metafield, a featured-image alt,
 * and the nightly MEDIA_IMAGE sweep) may REMOVE translations.
 *
 * MEASURED 2026-11-30 (CP_MESSBERICHT_2026-11-30.md, "leerer Wert"): a cleared
 * text is not an absent key but an entry `{ value: "", digest: sha256("") }`,
 * so it is PROVABLE (owner decision 2026-11-30): a stored baseline digest D for
 * the key, the key listed now with `value.trim() === ""`, and a digest that is
 * not D. A MISSING key or an empty / unread list stays no evidence at all, and
 * a locale whose read failed loses nothing.
 *
 * What the app then does is exactly what the same clearing does when saved IN
 * the app: with auto-translate on the translations are removed (a translation
 * of an empty text is the automation's own correction); with auto-translate
 * off they are removed only where the merchant switched "delete on change of
 * the primary text" on for UNRECONCILED surfaces (`purgeUnreconciledSurfaces`);
 * with both off they stay and only the baseline moves. NEVER without that
 * permission. No AI is involved, so no daily limit and no managed gate.
 * `neverPurge` stays on the rest of these entrances (a refresh that did not
 * land, an undelivered entry): only this proven case may remove.
 */

import type { StaleTranslation } from "./stale-translations.shared";
import type { TranslationChangePolicy } from "./translation-change-policy.server";

/** The one question: may a cleared text's translations be removed under this policy? */
export function mayRemoveClearedText(policy: Pick<TranslationChangePolicy, "autoTranslateExternalChanges" | "purgeUnreconciledSurfaces">): boolean {
  return policy.autoTranslateExternalChanges || policy.purgeUnreconciledSurfaces;
}

/**
 * The policy handed to `repairStaleTranslations` for a removal-only run. The
 * repair's own `mayPurge` reads `purgeOnPrimaryChange || autoTranslate`, and
 * `purgeOnPrimaryChange` is forced off while auto-translate is on; for these
 * unreconciled surfaces the merchant's stored answer is the unreconciled one.
 */
export function clearedRemovalPolicy(policy: TranslationChangePolicy): TranslationChangePolicy {
  return { ...policy, purgeOnPrimaryChange: policy.purgeUnreconciledSurfaces };
}

/** A source that Shopify lists with an empty value: a cleared text (a digest is required as evidence). */
export function isClearedSource(source: { value: string; digest: string | null }): boolean {
  return !!source.digest && !source.value.trim();
}

/** The removal entry of one (resource, key, locale). */
export function clearedEntry(args: {
  resourceId: string;
  resourceType: string;
  key: string;
  locale: string;
  digest: string;
}): StaleTranslation {
  return {
    key: args.key,
    locale: args.locale,
    resourceId: args.resourceId,
    resourceType: args.resourceType,
    reason: "primary-empty",
    primaryValue: "",
    digest: args.digest,
  };
}
