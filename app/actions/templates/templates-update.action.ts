import { data as json } from "react-router";
import { ENABLE_THEME_PRIMARY_EDIT } from "~/config/constants";
import { getFormString, getFormJSON } from "~/utils/form-data.utils";
import { logger } from "~/utils/logger.server";
import { collectRetranslationTaskIds } from "~/services/translations/retranslation-tasks.shared";
import { extractThemeIdFromResourceId } from "~/utils/theme-id";
import { resolveSelectedThemeId } from "~/services/theme-selection.server";
import { TRANSLATE_CONTENT, UPSERT_THEME_FILES } from "~/graphql/content.mutations";
import { GET_THEME_FILES, GET_SHOP_LOCALES } from "~/graphql/content.queries";
import { keyToFilename, replaceValuesInJson, countStringOccurrences, LOCALE_CONTENT_RESOURCE_TYPES, SETTINGS_DATA_RESOURCE_TYPES, resolveKeyJsonPaths, maskStructuralStrings, getAtPath, setAtPath, settingsDataLiveBase } from "~/utils/templates/templates.utils";
import { hasHtmlTags, isRichtextTopLevelError } from "~/utils/richtext-normalize.server";
import { HtmlAnalysisError, normalizeRichtextValuesInWorker } from "~/services/seo/html-worker.server";
import type { TemplatesActionContext, TranslatableField } from "./shared";
import type { DataResponse } from "~/types/data-response";
import { MAX_ISSUE_FIELDS, type ThemeSaveIssue } from "~/services/editor/theme-save-errors.shared";
import { markTranslationSaved } from "~/utils/translation-save-lock.server";
import {
  isThemeImageReference,
  keepsForeignMediaOnPrimaryChange,
} from "~/utils/theme-image-reference.shared";
import { resolveThemeImageReference } from "~/services/localized-media/theme-image-file.server";
import { findEchoFor } from "~/services/translations/translation-echo.shared";
import { unconfirmedPurgeKeys } from "~/services/translations/purge-warning.shared";
import {
  removeAndVerify,
  removeVerifiedWithGapReread,
  LOCALE_KEY_SEP,
} from "~/services/translations/verified-translations.server";

export async function handleUpdateContent(ctx: TemplatesActionContext): Promise<DataResponse> {
  const { admin, db, session, formData, groupId, domain, themeGroups, resourceId, keyToResourceId, keyToResourceType, selectedThemeId } = ctx;
  const locale = getFormString(formData, "locale");
  const primaryLocale = getFormString(formData, "primaryLocale");
  // Market scope for market-specific ("Translate & Adapt") theme translations.
  // Primary-locale theme content is always global, so only foreign locales carry it.
  const marketId = locale !== primaryLocale ? getFormString(formData, "marketId") : "";

  // Resolve the theme file that owns a translatable key's PRIMARY value.
  // JSON-template keys (section.*, collections.json.*) live in templates/*.json.
  // Locale-content keys (accessibility.*, general.*, shopify.checkout.*, …) live
  // in the theme's default locale file; these have no section/collections pattern,
  // so keyToFilename alone returns null and they were silently dropped from the
  // Shopify push — the silent-save bug.
  //
  // Shopify theme locale filenames are LOWERCASED (e.g. locales/pt-br.default.json
  // for a "pt-BR" shop locale), so we lowercase the constructed name. The real
  // default-locale file is also discovered by glob below (isLocaleDefaultFile),
  // which additionally covers themes whose default locale differs from the shop's
  // primary locale.
  // ONLINE_STORE_THEME is a ~99% duplicate of LOCALE_CONTENT (same accessibility.*
  // / general.* keys, same default locale file), so legacy rows of that type route
  // to the same file — this also makes resolution deterministic when a key exists
  // under both types (keyToResourceType's "last group wins" no longer matters).
  const LOCALE_CONTENT_TYPES = LOCALE_CONTENT_RESOURCE_TYPES;
  const resolveFilename = (key: string): string | null => {
    const templateFile = keyToFilename(key);
    if (templateFile) return templateFile;
    const resourceType = keyToResourceType.get(key) ?? "";
    if (LOCALE_CONTENT_TYPES.has(resourceType)) {
      return `locales/${primaryLocale.toLowerCase()}.default.json`;
    }
    // Two theme-settings tabs store merchant-entered VALUES (not schema labels) in
    // the theme's config/settings_data.json:
    //   • "Statische Abschnitte" (ONLINE_STORE_THEME_SETTINGS_DATA_SECTIONS) —
    //     keys section.<sectionId>.<blockId>.<setting>, values under current.sections.*
    //   • "Theme-Einstellungen" (ONLINE_STORE_THEME_SETTINGS_CATEGORY) — top-level
    //     theme settings like the Brand-information category (general.brand_headline,
    //     general.brand_description, …), values under current.<setting_id>. The
    //     translatable resourceId encodes this: OnlineStoreThemeSettingsCategory/
    //     Brand+information?theme_id=…&first_setting_id=brand_headline.
    // Neither key pattern has a ".json." segment, so keyToFilename returns null and
    // both were reported as unmapped and never pushed (the silent-drop bug). Route
    // both by resource type. replaceValuesInJson locates the value anywhere in the
    // file by old-value + last-segment keyHint, so the exact nesting is irrelevant.
    if (SETTINGS_DATA_RESOURCE_TYPES.has(resourceType)) {
      return "config/settings_data.json";
    }
    return null;
  };

  // Matches any theme default-locale file (exactly one exists per theme),
  // independent of the locale code or its casing.
  const isLocaleDefaultFile = (filename: string): boolean =>
    /^locales\/[^/]+\.default\.json$/i.test(filename);

  const changedFields: string[] = getFormJSON<string[]>(formData, "changedFields") || [];

  const allFormDataKeys: string[] = [];
  formData.forEach((_value, key) => { allFormDataKeys.push(key); });
  logger.debug("[TEMPLATES] Update content - start", {
    context: "Templates",
    formDataKeys: allFormDataKeys,
    locale,
    primaryLocale,
    isPrimaryLocale: locale === primaryLocale,
    changedFields,
  });

  const updatedFields: Record<string, string> = {};
  const allContent = themeGroups.flatMap(
    (group) => (group.translatableContent as unknown) as TranslatableField[]
  );
  const uniqueKeys = new Set(allContent.map((item) => item.key));

  const metadataKeys = new Set([
    "action", "itemId", "locale", "primaryLocale", "changedFields",
    "imageAltTexts", "changedAltTextIndices", "contentType", "marketId", "themeImageFileIds", "themeImageFieldKeys",
  ]);
  let formFieldCount = 0;
  formData.forEach((_value, key) => { if (!metadataKeys.has(key)) formFieldCount++; });

  for (const key of uniqueKeys) {
    const value = formData.get(key);
    if (typeof value === "string") {
      updatedFields[key] = value;
    }
  }

  logger.info("[TEMPLATES] Update content - field matching", {
    context: "Templates",
    dbUniqueKeys: uniqueKeys.size,
    formFieldEntries: formFieldCount,
    matchedFields: Object.keys(updatedFields).length,
    locale,
    isPrimaryLocale: locale === primaryLocale,
  });

  if (Object.keys(updatedFields).length === 0) {
    logger.warn("[TEMPLATES] Update content - NO fields matched! Save is a no-op.", {
      context: "Templates",
      sampleDbKeys: Array.from(uniqueKeys).slice(0, 3),
      sampleFormKeys: allFormDataKeys.filter((k) => !metadataKeys.has(k)).slice(0, 3),
    });
    return json({ success: true, actionType: "updateContent" });
  }

  // ─── CRITICAL: Reject empty primary-language fields ───────────────────────
  // Shopify permanently removes template fields when the primary-locale value is
  // saved as empty. Once removed, the field can NEVER be restored.
  // DO NOT remove this check — it protects against irreversible data loss.
  // ─────────────────────────────────────────────────────────────────────────
  if (locale === primaryLocale) {
    const emptyKeys = Object.entries(updatedFields)
      .filter(([, value]) => value.trim() === "")
      .map(([key]) => key);

    if (emptyKeys.length > 0) {
      logger.warn("[TEMPLATES] Blocked save — empty primary-locale fields detected", {
        context: "Templates",
        locale,
        emptyKeys,
      });
      return json({ success: false, errorKey: "emptyPrimaryFieldsError" }, { status: 400 });
    }
  }

  // ─── Theme IMAGE settings in the PRIMARY language ─────────────────────────
  // The original image of an `image_picker` setting is chosen in the app too.
  // Rules, each a false success if dropped:
  //  0. Which keys are image settings is decided by the FIELD's type, not by the
  //     shape of a value: the client names the keys it renders as pickers
  //     (`themeImageFieldKeys`) and the value the key held must also be an image
  //     reference. The list can only NARROW the rule - a text or url setting
  //     that holds a link or text of that shape stays text.
  //  1. The reference written into the theme file is derived HERE from a fresh
  //     read of the picked file (READY, a MediaImage, on Shopify's CDN) - the
  //     client names only the file id, never the text that lands in the theme.
  //  2. A key no theme file is known for (an app-embed setting, a resource
  //     type resolveFilename does not map) is refused up front.
  //  3. An image is never CLEARED here: a primary value saved empty makes
  //     Shopify remove the setting for good (the check above), and an image
  //     slot never takes anything but a reference.
  // `keepForeignKeys` is every image key: its foreign values are per-language
  // choices rather than translations, so a new original must not purge them.
  // `imagePathKeys` are those whose original really changes in this save.
  const keepForeignKeys = new Set<string>();
  const imagePathKeys = new Set<string>();
  const oldImageRefByKey = new Map<string, string>();
  if (locale === primaryLocale) {
    const oldPrimary = new Map<string, string>();
    for (const group of themeGroups) {
      for (const item of (group.translatableContent as unknown) as TranslatableField[]) {
        if (item.value !== undefined) oldPrimary.set(item.key, item.value); // last group wins, like oldValueMap
      }
    }
    const fieldKeysRaw = getFormJSON<unknown>(formData, "themeImageFieldKeys");
    const imageFieldKeys = new Set<string>(
      Array.isArray(fieldKeysRaw) ? fieldKeysRaw.filter((k): k is string => typeof k === "string") : [],
    );
    const fileIds = getFormJSON<Record<string, unknown>>(formData, "themeImageFileIds") ?? {};
    for (const [key, next] of Object.entries(updatedFields)) {
      const old = oldPrimary.get(key);
      if (!keepsForeignMediaOnPrimaryChange(imageFieldKeys.has(key), old)) continue;
      keepForeignKeys.add(key);
      if (old === next) continue;
      if (domain !== "theme" || !ENABLE_THEME_PRIMARY_EDIT) continue; // answered by the checks below
      const refuse = (errorKey: string, detail?: unknown) => {
        logger.warn("[TEMPLATES] Primary theme image save refused", { context: "Templates", key, errorKey, detail });
        return json({ success: false, errorKey, actionType: "updateContent" }, { status: 400 });
      };
      if (!isThemeImageReference(next)) return refuse("themeImageNoClear");
      if (!resolveFilename(key)) return refuse("themeImageNoFile", keyToResourceType.get(key));
      const resolved = await resolveThemeImageReference(admin, fileIds[key]);
      if (!resolved.ok) {
        return refuse(
          resolved.code === "fileNotReady"
            ? "themeImageNotReady"
            : resolved.code === "readFailed"
              ? "themeImageReadFailed"
              : "themeImageInvalid",
          resolved.code,
        );
      }
      updatedFields[key] = resolved.reference;
      if (resolved.reference !== old) {
        imagePathKeys.add(key);
        oldImageRefByKey.set(key, old as string);
      }
    }
  }

  const skippedKeys: string[] = [];
  /** The Task row this save handed the detached re-translation to — one group
   *  for the whole theme group, so at most one. Theme content has no webhook
   *  and no sync-side detection, so this response is the page's only chance to
   *  learn that a run is under way. */
  const retranslationTaskIds: string[] = [];
  /** Primary-change purge steps that did not complete: their translation rows were KEPT. */
  const purgeWarnings: string[] = [];
  let unconfirmedKeys: string[] = [];
  /** Foreign copies of an old original image whose removal Shopify confirmed: the page drops exactly these rows. */
  const removedImageCopies: Array<{ key: string; locale: string; marketId: string }> = [];
  /** False when this save neither purges nor re-translates the foreign rows
   *  (both switches off): the page must then keep them in its cache. */
  let foreignRowsInvalidated = true;
  /** Theme keys whose MARKET overrides a purge CONFIRMED removed (reported so
   *  the page drops exactly those market rows from its own cache). */
  const marketPurgedKeys = new Set<string>();
  const noDigestKeys: string[] = [];
  const failedDeleteKeys: string[] = [];
  const shopifyErrors: string[] = [];

  // STEP 1: Register translations with Shopify (only for foreign locales)
  if (locale !== primaryLocale) {
    const digestMap = new Map<string, string>();
    for (const item of allContent) {
      if (item.digest) digestMap.set(item.key, item.digest);
    }

    // The cached digests above (from db.themeContent) go stale the moment the
    // primary content changes on Shopify — e.g. a foreign-locale "Accept &
    // Translate" writes the primary base value before registering the foreign
    // translation. Registering with a stale digest fails with "Translatable
    // content hash is invalid". Fetch fresh digests LIVE per resource (mirrors
    // the AI translate handler's getCachedDigest) and prefer them over the cache.
    const liveDigestCache = new Map<string, Map<string, string>>();
    const fetchLiveDigest = async (resId: string, key: string): Promise<string> => {
      if (!liveDigestCache.has(resId)) {
        const map = new Map<string, string>();
        try {
          const resp = await admin.graphql(
            `#graphql
              query getTranslatableContent($resourceId: ID!) {
                translatableResource(resourceId: $resourceId) {
                  translatableContent { key digest }
                }
              }`,
            { variables: { resourceId: resId } },
          );
          const d = await resp.json();
          const content = d.data?.translatableResource?.translatableContent || [];
          for (const c of content as Array<{ key: string; digest?: string }>) {
            if (c.digest) map.set(c.key, c.digest);
          }
        } catch (digestErr) {
          logger.warn("[TEMPLATES] Live digest fetch failed — falling back to cached digest", {
            context: "Templates",
            resourceId: resId,
            error: digestErr instanceof Error ? digestErr.message : String(digestErr),
          });
        }
        liveDigestCache.set(resId, map);
      }
      return liveDigestCache.get(resId)!.get(key) || "";
    };

    const translationsByResource = new Map<
      string,
      Array<{ key: string; value: string; locale: string; translatableContentDigest: string }>
    >();
    const deletionsByResource = new Map<string, string[]>();

    for (const [key, value] of Object.entries(updatedFields)) {
      const fieldResId = keyToResourceId.get(key) || resourceId;

      if (value === "") {
        const existing = deletionsByResource.get(fieldResId) || [];
        existing.push(key);
        deletionsByResource.set(fieldResId, existing);
        continue;
      }

      // Prefer a fresh live digest; fall back to the cached one only if the
      // live fetch produced nothing (network error or key not currently present).
      const digest = (await fetchLiveDigest(fieldResId, key)) || digestMap.get(key) || "";
      if (!digest) {
        logger.warn("[TEMPLATES] No digest for key — skipping Shopify save", {
          context: "Templates",
          key,
          locale,
          resourceId: fieldResId,
        });
        skippedKeys.push(key);
        noDigestKeys.push(key);
        continue;
      }

      if (!translationsByResource.has(fieldResId)) translationsByResource.set(fieldResId, []);
      translationsByResource.get(fieldResId)!.push({ key, value, locale, translatableContentDigest: digest });
    }

    // Send one translationsRegister call per resource ID.
    // NOTE: reuse the function-scope `shopifyErrors` declared above — do NOT
    // re-declare it here. A local `const shopifyErrors` shadowed the outer one,
    // so the final `if (shopifyErrors.length > 0)` check (which reads the outer
    // variable) was always empty and partial Shopify rejections were reported
    // as success: true — the silent-error bug on Theme-Standardinhalte saves.
    for (const [resId, translationInputs] of translationsByResource) {
      if (translationInputs.length === 0) continue;

      // §5.2 Divergenz-Guard: never register foreign translations against a
      // resource whose embedded theme_id differs from the selected theme —
      // otherwise a stale/mis-scoped resourceId would silently write into a
      // FOREIGN theme. Theme-agnostic resources (no theme_id → null) and an unset
      // selection are always allowed.
      const resThemeId = extractThemeIdFromResourceId(resId);
      if (selectedThemeId && resThemeId && resThemeId !== selectedThemeId) {
        logger.error("[TEMPLATES] Cross-theme write blocked — resource belongs to a different theme than selected", {
          context: "Templates",
          resourceId: resId,
          resThemeId,
          selectedThemeId,
          locale,
        });
        skippedKeys.push(...translationInputs.map((t) => t.key));
        shopifyErrors.push(
          `Refusing to write translations into a different theme than the selected one (resource ${resId}).`
        );
        continue;
      }

      logger.info("[TEMPLATES] Sending translations to Shopify", {
        context: "Templates",
        resourceId: resId,
        locale,
        fieldCount: translationInputs.length,
        sampleKeys: translationInputs.slice(0, 3).map((t) => t.key),
      });

      try {
        const response = await admin.graphql(TRANSLATE_CONTENT, {
          variables: {
            resourceId: resId,
            translations: marketId
              ? translationInputs.map((t) => ({ ...t, marketId }))
              : translationInputs,
          },
        });
        const data = await response.json();

        if (data.data?.translationsRegister?.userErrors?.length > 0) {
          const errors = data.data.translationsRegister.userErrors;
          logger.error("[TEMPLATES] Shopify translation errors", {
            context: "Templates",
            errors,
            resourceId: resId,
            locale,
          });
          skippedKeys.push(...translationInputs.map((t) => t.key));
          shopifyErrors.push(errors[0].message);
        } else {
          // Shopify can return NO userErrors yet register NOTHING — App-Embed keys
          // (ONLINE_STORE_THEME_APP_EMBED) silently no-op this way. The mutation
          // echoes back the translations it actually stored, so confirm every key
          // we sent is present. A missing key never persisted on Shopify and must
          // NOT be mirrored into the local DB (skippedKeys → excluded from the DB
          // upsert below) — otherwise the DB shows a value the storefront never
          // received and the save is reported as success (the silent-save bug).
          const echoedTranslations: Array<{ key: string; locale: string }> =
            data.data?.translationsRegister?.translations ?? [];
          const registeredKeys = new Set(echoedTranslations.map((t) => t.key));
          // The shared matcher (locale compared case-insensitively). Older echo
          // shapes without a locale keep matching on the key alone.
          const notPersisted = translationInputs.filter(
            (t) =>
              !findEchoFor(
                echoedTranslations.map((e) => ({ ...e, locale: e.locale ?? t.locale })),
                { key: t.key, locale: t.locale },
              ),
          );
          if (notPersisted.length > 0) {
            logger.error("[TEMPLATES] Shopify returned no error but registered no translation for some keys", {
              context: "Templates",
              resourceId: resId,
              locale,
              missingKeys: notPersisted.map((t) => t.key),
              registeredCount: registeredKeys.size,
            });
            skippedKeys.push(...notPersisted.map((t) => t.key));
            shopifyErrors.push(
              `Shopify did not store ${notPersisted.length} translation(s) although it reported no error: ${notPersisted
                .slice(0, 5)
                .map((t) => t.key)
                .join(", ")}`
            );
          }
          if (notPersisted.length < translationInputs.length) {
            logger.info("[TEMPLATES] Shopify translations registered successfully", {
              context: "Templates",
              locale,
              resourceId: resId,
              fieldCount: translationInputs.length - notPersisted.length,
            });
          }
        }
      } catch (registerError) {
        const errorMsg = registerError instanceof Error ? registerError.message : String(registerError);
        logger.error("[TEMPLATES] translationsRegister failed", {
          context: "Templates",
          error: errorMsg,
          resourceId: resId,
        });
        skippedKeys.push(...translationInputs.map((t) => t.key));
        shopifyErrors.push(errorMsg);
      }
    }

    // Delete cleared translations from Shopify via translationsRemove.
    // NOTE: reuse the function-scope `failedDeleteKeys` declared above — do NOT
    // re-declare it. A shadowing local meant failed deletions were never
    // excluded from the local DB delete below, silently diverging DB ↔ Shopify.
    for (const [resId, keysToDelete] of deletionsByResource) {
      if (keysToDelete.length === 0) continue;

      logger.info("[TEMPLATES] Deleting cleared translations from Shopify", {
        context: "Templates",
        resourceId: resId,
        locale,
        keyCount: keysToDelete.length,
        sampleKeys: keysToDelete.slice(0, 3),
      });

      try {
        // Echo first, then a RE-READ on a gap: a key Shopify never held (a
        // DB-only ThemeTranslation row, written on purpose when the register
        // found no digest) is echoed as nothing, and without the re-read the
        // merchant could never clear it. Foreign saves only send CHANGED fields.
        const removal = await removeAndVerify(admin, resId, keysToDelete, locale, marketId);
        // Claimed only once a removal really happened on Shopify (echo, not
        // re-read): aborting a run over a no-op would cost it for nothing.
        // Global layer only.
        const removedByEcho = [...removal.confirmedKeys].filter((k) => !removal.confirmedByRead?.has(k));
        if (!marketId && removedByEcho.length > 0) markTranslationSaved(resId);

        const notRemoved = keysToDelete.filter((k) => !removal.confirmedKeys.has(k));
        if (notRemoved.length > 0) {
          logger.error("[TEMPLATES] Shopify did not confirm the removal of cleared translations", {
            context: "Templates",
            resourceId: resId,
            locale,
            notRemovedKeys: notRemoved,
            errors: removal.userErrors,
          });
          failedDeleteKeys.push(...notRemoved);
          shopifyErrors.push(
            removal.userErrors.length > 0
              ? removal.userErrors[0].message
              : `Shopify did not remove ${notRemoved.length} cleared translation(s) although it reported no error: ${notRemoved
                  .slice(0, 5)
                  .join(", ")}`
          );
        }
        if (notRemoved.length < keysToDelete.length) {
          logger.info("[TEMPLATES] Cleared translations removed from Shopify", {
            context: "Templates",
            resourceId: resId,
            keyCount: keysToDelete.length - notRemoved.length,
            locale,
          });
        }
      } catch (removeError) {
        const errorMsg = removeError instanceof Error ? removeError.message : String(removeError);
        logger.error("[TEMPLATES] translationsRemove failed for cleared fields", {
          context: "Templates",
          error: errorMsg,
          resourceId: resId,
        });
        failedDeleteKeys.push(...keysToDelete);
        shopifyErrors.push(errorMsg);
      }
    }

    // Surface no-digest skips too: these keys are saved to neither Shopify nor
    // the local DB (they are filtered out of the DB upsert below), so without an
    // error the user would be told the save succeeded while nothing persisted.
    if (noDigestKeys.length > 0) {
      shopifyErrors.push(
        `Missing Shopify digest for ${noDigestKeys.length} field(s) — try reloading the content first: ${noDigestKeys.slice(0, 5).join(", ")}`
      );
    }

    const totalShopifyOps =
      [...translationsByResource.values()].reduce((n, arr) => n + arr.length, 0) +
      [...deletionsByResource.values()].reduce((n, arr) => n + arr.length, 0);
    const totalFailed = skippedKeys.length + failedDeleteKeys.length;
    if (totalFailed > 0 && totalFailed >= totalShopifyOps) {
      throw new Error(`Shopify rejected all changes: ${shopifyErrors.join("; ")}`);
    }
  }

  // STEP 2: Update local database
  if (locale === primaryLocale) {
    // Primary-language editing writes the source value into a theme file via
    // themeFilesUpsert (STEP 2a) — which only exists for the `theme` domain
    // (contentType "templates"). The other ThemeContent rubrics (system /
    // delivery / online_store_extras / selling_plans / customer_privacy) are
    // backed by Shopify RESOURCES with no theme file, and the app has no
    // resource-update mutation for their originals, so their primary value is
    // authoritative in Shopify admin. Reject cleanly instead of failing to map
    // keys to a non-existent file — which surfaced the confusing "not editable
    // in the primary language (no matching theme file)" partial-failure. Foreign
    // translations (STEP 1) still work for these resources via translationsRegister.
    if (domain !== "theme") {
      logger.warn("[TEMPLATES] Primary locale save rejected — resource-backed domain has no theme file", {
        context: "Templates",
        domain,
        keys: Object.keys(updatedFields),
      });
      return json(
        {
          success: false,
          error:
            "Primary-language editing is not available for this content type — edit the original in your Shopify admin. You can still translate it into other languages.",
          errors: [{ errorKey: "themeSaveNotAvailable" }],
        },
        { status: 400 }
      );
    }

    if (!ENABLE_THEME_PRIMARY_EDIT) {
      logger.warn("[TEMPLATES] Primary locale save rejected - ENABLE_THEME_PRIMARY_EDIT is false", {
        context: "Templates",
        locale,
        fieldCount: Object.keys(updatedFields).length,
      });
      return json(
        {
          success: false,
          error: "Primary locale editing for templates requires write_themes scope (not yet enabled)",
          errors: [{ errorKey: "themeSaveScopeDisabled" }],
        },
        { status: 403 }
      );
    }

    // Tracks which changed primary keys actually reached Shopify. Only these are
    // written to the local DB (STEP 2b), and only an empty failure set returns
    // success — never report a save the storefront never received.
    const pushedPrimaryKeys = new Set<string>();
    const failedPrimaryKeys: string[] = [];
    const primarySaveErrors: string[] = [];
    // The same failures as STRUCTURED issues: the client renders them in the
    // merchant's language; `primarySaveErrors` stays the English fallback.
    const primarySaveIssues: ThemeSaveIssue[] = [];
    const issueFields = (keys: string[]) => ({ fields: keys.slice(0, MAX_ISSUE_FIELDS), count: keys.length });
    // Shopify's own userErrors / thrown messages, shown in its words.
    const rawShopifyErrors: string[] = [];
    // The value ACTUALLY written into the theme file per key. May differ from
    // updatedFields[key] when autofix/normalize rewrote it (e.g. richtext
    // normalization). STEP 2b mirrors THIS into the DB so the DB and the theme
    // file stay byte-identical — otherwise the next primary save builds
    // oldValueMap from the raw DB value, cannot find it in the (normalized) file,
    // and reports the change as an unlocatable/failed key.
    const pushedValueByKey = new Map<string, string>();

    // Merchant-selected handling of Shopify's richtext top-level-node rule for
    // theme-settings values (config/settings_data.json). See AISettings.themeRichtextMode.
    //   autofix   (default) — push raw; on the specific rejection, normalize + retry once.
    //   normalize           — normalize HTML-bearing settings values before the first push.
    //   error               — never rewrite; surface a clear instruction.
    const SETTINGS_DATA_FILE = "config/settings_data.json";
    const richtextSetting = await db.aISettings.findUnique({
      where: { shop: session.shop },
      select: { themeRichtextMode: true },
    });
    const richtextMode = richtextSetting?.themeRichtextMode ?? "autofix";

    // STEP 2a: Push primary locale changes to Shopify via themeFilesUpsert
    {
      const oldValueMap = new Map<string, string>();
      for (const group of themeGroups) {
        const content = (group.translatableContent as unknown) as TranslatableField[];
        for (const item of content) {
          if (updatedFields[item.key] !== undefined && item.value !== undefined) {
            oldValueMap.set(item.key, item.value);
          }
        }
      }

      const keysByFilename = new Map<string, string[]>();
      const unmappedKeys: string[] = [];
      for (const key of Object.keys(updatedFields)) {
        if (oldValueMap.get(key) === updatedFields[key]) continue;

        const filename = resolveFilename(key);
        if (filename) {
          const existing = keysByFilename.get(filename) || [];
          existing.push(key);
          keysByFilename.set(filename, existing);
        } else {
          unmappedKeys.push(key);
        }
      }

      // Unmapped keys are changed primary values we cannot push to any theme file.
      // They must NOT be silently saved to the local DB as success — that is the
      // exact divergence (DB updated, Shopify untouched, user told "saved") this
      // handler now guards against. Record them as failures so the response below
      // reports success: false.
      if (unmappedKeys.length > 0) {
        logger.error("[TEMPLATES] Changed primary keys could not be mapped to a theme file — cannot push to Shopify", {
          context: "Templates",
          unmappedKeys,
        });
        failedPrimaryKeys.push(...unmappedKeys);
        primarySaveErrors.push(
          `These fields are not editable in the primary language (no matching theme file): ${unmappedKeys.slice(0, 5).join(", ")}`
        );
        primarySaveIssues.push({ errorKey: "themeSaveNotEditable", ...issueFields(unmappedKeys) });
      }

      if (keysByFilename.size > 0) {
        // Theme-Auswahl: push primary-locale changes to the theme the merchant
        // selected. Reuse the selection already resolved for this request (the same
        // value the §5.2 foreign-path guard uses) so Primary + Foreign target ONE
        // theme and we avoid a redundant GET_THEMES; resolve only if the caller did
        // not provide it. resolveSelectedThemeId falls back to MAIN when
        // unset/invalid (see PLAN_THEME_SELECTION §5).
        const themeId =
          selectedThemeId !== undefined
            ? selectedThemeId
            : await resolveSelectedThemeId(session.shop, admin);

        if (!themeId) {
          logger.error("[TEMPLATES] No theme found — cannot push primary locale changes", {
            context: "Templates",
          });
          return json(
            {
              success: false,
              error: "No theme found. Cannot save primary locale changes to Shopify.",
              errors: [{ errorKey: "themeSaveNoTheme" }],
            },
            { status: 500 }
          );
        }
        // If a default-locale file is involved, also request it by glob so we get
        // the theme's ACTUAL default-locale file even when its name differs from
        // our constructed locales/<primaryLocale>.default.json (locale casing, or
        // a theme whose default locale ≠ the shop's primary locale).
        const hasLocaleDefault = Array.from(keysByFilename.keys()).some(isLocaleDefaultFile);
        const filenames = Array.from(keysByFilename.keys());
        // …and the primary language's OWN locale file. A theme whose default
        // locale is not the shop's primary one (Dawn ships en.default.json, a
        // German shop's texts live in de.json) serves the primary storefront
        // from `locales/<primary>.json`, and that is where the value the
        // merchant sees and edits sits. Writing the default file instead found
        // no matching value, pushed nothing and failed every such save
        // ("Primary locale save did not fully persist", pushedCount 0).
        if (hasLocaleDefault) {
          filenames.push("locales/*.default.json");
          for (const name of new Set([`locales/${primaryLocale}.json`, `locales/${primaryLocale.toLowerCase()}.json`])) {
            if (!filenames.includes(name)) filenames.push(name);
          }
        }

        logger.info("[TEMPLATES] Reading theme files from Shopify", {
          context: "Templates",
          themeId,
          filenames,
        });

        const filesResponse = await admin.graphql(GET_THEME_FILES, { variables: { themeId, filenames } });
        const filesData = await filesResponse.json();

        logger.debug("[TEMPLATES] Raw theme files response", {
          context: "Templates",
          hasTheme: !!filesData.data?.theme,
          hasFiles: !!filesData.data?.theme?.files,
          nodeCount: filesData.data?.theme?.files?.nodes?.length ?? 0,
          errors: (filesData as any).errors,
        });

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const fileNodes: any[] = filesData.data?.theme?.files?.nodes || [];

        const fileShopifyErrors: string[] = [];
        const leadingCommentRegex = /^\s*\/\*[\s\S]*?\*\/\s*/;

        // A locale-content key IS a JSON path: `templates.404.title` is
        // `templates["404"].title` in the locale file. Asking by path is exact,
        // where the value search beside it matches the old text ANYWHERE and
        // can rewrite a different key that happens to hold the same words
        // ("Suchen", "Schliessen", an untranslated copy).
        const pathOf = (key: string) => key.split(".");
        const getByPath = (obj: unknown, key: string): unknown => {
          let cursor: unknown = obj;
          for (const part of pathOf(key)) {
            if (!cursor || typeof cursor !== "object") return undefined;
            cursor = (cursor as Record<string, unknown>)[part];
          }
          return cursor;
        };
        const replaceByPath = (
          obj: unknown,
          replacements: Map<string, { oldValue: string; newValue: string; keyHint: string }>,
        ): Set<string> => {
          const done = new Set<string>();
          for (const [key, { oldValue, newValue }] of replacements) {
            if (getByPath(obj, key) !== oldValue) continue;
            const parts = pathOf(key);
            const parent = getByPath(obj, parts.slice(0, -1).join(".")) as Record<string, unknown>;
            parent[parts[parts.length - 1]] = newValue;
            done.add(key);
          }
          return done;
        };
        // Per KEY, which locale file holds its old primary value at its own
        // path — the exact constructed name, the primary language's own file,
        // then the theme's default file, first match wins. A partial de.json
        // serves some keys itself and leaves the rest to the default file, so
        // one file per SAVE would miss every key of the other.
        const assignLocaleKeysByPath = (
          filename: string,
          keys: string[],
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ): { groups: Map<string, { node: any; keys: string[] }>; unresolved: string[] } => {
          const lower = (value: unknown) => (typeof value === "string" ? value.toLowerCase() : "");
          const own = `locales/${primaryLocale.toLowerCase()}.json`;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const candidates: any[] = [
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            fileNodes.find((n: any) => lower(n.filename) === filename.toLowerCase()),
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            fileNodes.find((n: any) => lower(n.filename) === own),
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            fileNodes.find((n: any) => typeof n.filename === "string" && isLocaleDefaultFile(n.filename)),
          ].filter((node, index, all) => node && all.indexOf(node) === index);
          const parsed = candidates.map((node) => {
            const raw = node?.body?.content ?? node?.body;
            if (typeof raw !== "string") return undefined;
            try {
              return JSON.parse(raw.replace(leadingCommentRegex, ""));
            } catch {
              return undefined;
            }
          });
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const groups = new Map<string, { node: any; keys: string[] }>();
          const unresolved: string[] = [];
          for (const key of keys) {
            const oldValue = oldValueMap.get(key) ?? "";
            const at = parsed.findIndex((json) => json !== undefined && getByPath(json, key) === oldValue);
            if (at < 0) {
              unresolved.push(key);
              continue;
            }
            const node = candidates[at];
            const group = groups.get(node.filename) ?? { node, keys: [] };
            group.keys.push(key);
            groups.set(node.filename, group);
          }
          return { groups, unresolved };
        };

        // Which locale file holds the primary values of `keys`: the exact
        // constructed name first, then the primary language's own file, then
        // the theme's default file — and among those the first that contains
        // the most of the old values (checked on a throwaway parse, so the real
        // replacement below still starts from the untouched content).
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const pickLocaleFileNode = (filename: string, keys: string[]): any => {
          const lower = (value: unknown) => (typeof value === "string" ? value.toLowerCase() : "");
          const own = `locales/${primaryLocale.toLowerCase()}.json`;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const candidates: any[] = [
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            fileNodes.find((n: any) => lower(n.filename) === filename.toLowerCase()),
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            fileNodes.find((n: any) => lower(n.filename) === own),
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            fileNodes.find((n: any) => typeof n.filename === "string" && isLocaleDefaultFile(n.filename)),
          ].filter((node, index, all) => node && all.indexOf(node) === index);
          let best: { node: unknown; hits: number } | null = null;
          for (const node of candidates) {
            const raw = node?.body?.content ?? node?.body;
            if (typeof raw !== "string") continue;
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw.replace(leadingCommentRegex, ""));
            } catch {
              continue;
            }
            const probe = new Map<string, { oldValue: string; newValue: string; keyHint: string }>();
            for (const key of keys) {
              const parts = key.split(".");
              probe.set(key, { oldValue: oldValueMap.get(key) || "", newValue: "", keyHint: parts[parts.length - 1] });
            }
            const hits = replaceValuesInJson(parsed, probe).size;
            if (!best || hits > best.hits) best = { node, hits };
            if (hits === keys.length) break;
          }
          if (candidates.length > 1) {
            logger.info("[TEMPLATES] Locale file chosen for primary values", {
              context: "Templates",
              requested: filename,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              chosen: (best?.node as any)?.filename ?? candidates[0]?.filename,
              hits: best?.hits ?? 0,
              keys: keys.length,
            });
          }
          return best && best.hits > 0 ? best.node : candidates[0];
        };

        // Build one themeFilesUpsert entry for a file. Kept free of outer failure
        // side-effects so it can be re-run for the autofix retry (it re-parses the
        // original Shopify content each call, so it is idempotent). When
        // `normalized` is given, its richtext values replace the submitted ones in
        // config/settings_data.json, rewritten to satisfy Shopify's
        // top-level-node rule (plain-text values are left untouched by the normalizer).
        const buildFileEntry = (
          filename: string,
          keys: string[],
          normalized: ReadonlyMap<string, string> | null,
          // A locale-file group already resolved PER KEY by JSON path (see
          // `assignLocaleKeysByPath`): the node to write, and replace by path.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          // `searchKeys`: keys of the SAME file that no path matched — searched
          // by value in this one build, because two upsert entries for one
          // file would each start from the original and the second would
          // throw the first one's change away.
          resolved?: { node: any; searchKeys?: Set<string> },
        ): {
          entry?: { filename: string; body: { type: string; value: string } };
          replacedKeys: string[];
          missedKeys: string[];
          /** Image keys whose old reference sits in more places than this save names. */
          ambiguousKeys?: string[];
          // Final value written per replaced key (post-normalization). Used to keep
          // the DB mirror consistent with what actually landed in the theme file.
          pushedValues: Map<string, string>;
          error?: string;
        } => {
          // Template files match by exact name. For the default-locale file, the
          // theme may name it differently than our constructed name (casing, or a
          // different default locale), so fall back to the single *.default.json
          // node Shopify returned for the glob.
          // For the default-locale file there can be TWO homes for a primary
          // value — the primary language's own file, and the theme's default
          // file — so the candidates are tried in that order and the one that
          // actually holds the old values wins (see the filename list above).
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const fileNode = resolved
            ? resolved.node
            : isLocaleDefaultFile(filename)
            ? pickLocaleFileNode(filename, keys)
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            : fileNodes.find((n: any) => n.filename === filename);
          const actualFilename: string = fileNode?.filename ?? filename;

          const rawContent = fileNode?.body?.content ?? fileNode?.body;
          if (!rawContent || typeof rawContent !== "string") {
            logger.warn("[TEMPLATES] Theme file not found or no text content", {
              context: "Templates",
              filename,
              keys,
              rawContentType: typeof rawContent,
            });
            return { replacedKeys: [], missedKeys: [...keys], pushedValues: new Map(), error: `File not found or not a text file: ${filename}` };
          }

          const hasLeadingComment = leadingCommentRegex.test(rawContent);
          const jsonContent = hasLeadingComment ? rawContent.replace(leadingCommentRegex, "") : rawContent;

          let fileJson: unknown;
          try {
            fileJson = JSON.parse(jsonContent);
          } catch {
            logger.error("[TEMPLATES] Failed to parse theme file JSON", {
              context: "Templates",
              filename,
              contentPreview: rawContent.substring(0, 500),
            });
            return { replacedKeys: [], missedKeys: [...keys], pushedValues: new Map(), error: `Invalid JSON in file: ${filename}` };
          }

          const replacements = new Map<string, { oldValue: string; newValue: string; keyHint: string }>();
          for (const key of keys) {
            const oldValue = oldValueMap.get(key) || "";
            let newValue = updatedFields[key];
            if (filename === SETTINGS_DATA_FILE) newValue = normalized?.get(key) ?? newValue;
            const keyParts = key.split(".");
            const keyHint = keyParts[keyParts.length - 1];
            replacements.set(key, { oldValue, newValue, keyHint });
          }

          // PATH first. A key names its section (and block), so the JSON path is
          // derived from it (`resolveKeyJsonPaths`) and used ONLY if it exists and
          // currently holds the old value this save expects - the file decides,
          // so a wrong guess costs nothing. Such a key is written at exactly that
          // slot and is never counted for ambiguity (two blocks both holding
          // "Column" are told apart by their block ids).
          const pathAssignments = new Map<string, string[]>();
          const searchEligible = resolved ? keys.filter((k) => resolved.searchKeys?.has(k)) : keys;
          for (const key of searchEligible) {
            const old = oldValueMap.get(key) || "";
            if (!old) continue;
            const hits = resolveKeyJsonPaths(key, actualFilename, fileJson).filter((path) => getAtPath(fileJson, path) === old);
            if (hits.length === 1) pathAssignments.set(key, hits[0]);
          }
          // Two keys addressing the same slot cannot both be written there.
          const slotUse = new Map<string, number>();
          for (const path of pathAssignments.values()) slotUse.set(path.join("\u0000"), (slotUse.get(path.join("\u0000")) ?? 0) + 1);
          for (const [key, path] of [...pathAssignments]) if ((slotUse.get(path.join("\u0000")) ?? 0) > 1) pathAssignments.delete(key);

          // FALLBACK: a key whose path could not be resolved is found by VALUE.
          // A search rewrites the first slot holding the old value for every key
          // that carries it, so such a key (text or image) is written ONLY when
          // its old value occurs EXACTLY ONCE in this file as a parsed JSON string
          // value AND exactly one searched key of this file carries it; otherwise
          // the whole save is refused BEFORE any write. Keys resolved by exact
          // path (locale files, the path above) are exempt. Other presets of
          // settings_data.json are not live values: neither counted nor written
          // (the live preset is, when `current` names one).
          // The search may only ever touch SETTING values: structural strings
          // (the preset pointer, section/block `type`, order arrays) and the slots
          // already claimed by a path-resolved key are masked for its duration and
          // restored / finally written below. The masks go in BEFORE the search
          // view is built (the view copies top-level primitives).
          const CLAIMED = "\u0000claimed-by-path";
          const isStructuredFile = /^(templates|sections)\/.+\.json$/.test(actualFilename) || actualFilename === SETTINGS_DATA_FILE;
          const liveBase = settingsDataLiveBase(fileJson); // read before the pointer is masked
          const restoreStructure = isStructuredFile ? maskStructuralStrings(fileJson, actualFilename) : () => {};
          let replacedKeys: Set<string>;
          try {
          for (const path of pathAssignments.values()) setAtPath(fileJson, path, CLAIMED);
          const searchTree: unknown = (() => {
            if (actualFilename !== SETTINGS_DATA_FILE || !fileJson || typeof fileJson !== "object" || Array.isArray(fileJson)) return fileJson;
            const file = fileJson as Record<string, unknown>;
            const rest = Object.fromEntries(Object.entries(file).filter(([k]) => k !== "presets"));
            const base = liveBase;
            return base[0] === "presets" ? { ...rest, presets: { [base[1]]: getAtPath(file, base) } } : rest;
          })();
          const searchedKeys = searchEligible.filter((k) => !pathAssignments.has(k));
          const ambiguousKeys = searchedKeys.filter((key) => {
            const old = oldValueMap.get(key) || "";
            if (!old) return false;
            // EVERY key of the file carrying this old value counts, the
            // path-resolved ones too: their slot still holds it.
            const sameOldInFile = searchEligible.filter((other) => (oldValueMap.get(other) || "") === old).length;
            return sameOldInFile !== 1 || countStringOccurrences(searchTree, old) > 1;
          });
          if (ambiguousKeys.length > 0) {
            return { replacedKeys: [], missedKeys: [], ambiguousKeys, pushedValues: new Map() };
          }

          if (resolved) {
            const byPath = new Map([...replacements].filter(([k]) => !resolved.searchKeys?.has(k)));
            const bySearch = new Map([...replacements].filter(([k]) => resolved.searchKeys?.has(k) && !pathAssignments.has(k)));
            replacedKeys = new Set([...replaceByPath(fileJson, byPath), ...replaceValuesInJson(searchTree, bySearch)]);
          } else {
            replacedKeys = replaceValuesInJson(
              searchTree,
              new Map([...replacements].filter(([k]) => !pathAssignments.has(k))),
            );
          }
          } finally {
            // The masks never outlive the search, whatever happened in it.
            restoreStructure();
          }
          for (const [key, path] of pathAssignments) {
            if (setAtPath(fileJson, path, replacements.get(key)!.newValue)) replacedKeys.add(key);
          }
          const missedKeys = keys.filter((k) => !replacedKeys.has(k));

          // Record the value that actually went into the file (post-normalization)
          // for every replaced key, so STEP 2b can mirror the exact same value.
          const pushedValues = new Map<string, string>();
          for (const key of replacedKeys) {
            const r = replacements.get(key);
            if (r) pushedValues.set(key, r.newValue);
          }

          logger.info("[TEMPLATES] Value replacement results", {
            context: "Templates",
            filename,
            totalKeys: keys.length,
            replacedCount: replacedKeys.size,
            replacedKeys: Array.from(replacedKeys),
            missedKeys,
            normalizeSettings: normalized !== null,
          });

          const entry =
            replacedKeys.size > 0
              ? {
                  filename: actualFilename,
                  body: {
                    type: "TEXT",
                    value: hasLeadingComment
                      ? rawContent.match(leadingCommentRegex)![0] + JSON.stringify(fileJson, null, 2)
                      : JSON.stringify(fileJson, null, 2),
                  },
                }
              : undefined;

          return { entry, replacedKeys: Array.from(replacedKeys), missedKeys, pushedValues };
        };

        // The HTML-bearing settings values, rewritten in ONE worker job: all of
        // them or none. Null = the job failed, nothing is rewritten.
        const normalizeSettingsValues = async (): Promise<Map<string, string> | null> => {
          const keys = (keysByFilename.get(SETTINGS_DATA_FILE) ?? []).filter((key) => hasHtmlTags(updatedFields[key]));
          try {
            const values = await normalizeRichtextValuesInWorker(
              keys.map((key) => updatedFields[key]),
              { owner: session.shop, interactive: true },
            );
            return new Map(keys.map((key, index) => [key, values[index]]));
          } catch (error) {
            if (!(error instanceof HtmlAnalysisError)) throw error;
            logger.warn("[TEMPLATES] Richtext values could not be normalised; left as typed", {
              context: "Templates",
              reason: error.reason,
              keys: keys.length,
            });
            return null;
          }
        };

        const runUpsert = async (
          files: Array<{ filename: string; body: { type: string; value: string } }>,
        ): Promise<{ errors: string[]; upsertedFilenames: string[] }> => {
          const upsertResponse = await admin.graphql(UPSERT_THEME_FILES, {
            variables: { themeId, files },
          });
          const upsertData = await upsertResponse.json();
          const userErrors = upsertData.data?.themeFilesUpsert?.userErrors ?? [];
          return {
            errors: userErrors.map((e: { message: string }) => e.message),
            upsertedFilenames:
              upsertData.data?.themeFilesUpsert?.upsertedThemeFiles?.map((f: { filename: string }) => f.filename) ?? [],
          };
        };

        // First pass. In "normalize" mode we rewrite settings-data richtext up front;
        // "autofix"/"error" push the merchant's HTML verbatim and only react on error.
        const filesToUpsert: Array<{ filename: string; body: { type: string; value: string } }> = [];
        const stagedKeys: string[] = [];
        // Locale-file keys are resolved per key by path first; only what no
        // file holds at its path falls back to the value search (a key whose
        // path in the file differs from its translation key).
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const passes: Array<{ filename: string; keys: string[]; resolved?: { node: any; searchKeys?: Set<string> } }> = [];
        for (const [filename, keys] of keysByFilename) {
          if (!isLocaleDefaultFile(filename)) {
            passes.push({ filename, keys });
            continue;
          }
          const { groups, unresolved } = assignLocaleKeysByPath(filename, keys);
          const searchKeysByFile = new Map<string, Set<string>>();
          if (unresolved.length > 0) {
            const fallback = pickLocaleFileNode(filename, unresolved);
            const shared = fallback && groups.get(fallback.filename);
            if (shared) {
              shared.keys.push(...unresolved);
              searchKeysByFile.set(fallback.filename, new Set(unresolved));
            } else {
              passes.push({ filename, keys: unresolved });
            }
          }
          for (const [actual, group] of groups) {
            passes.push({
              filename: actual,
              keys: group.keys,
              resolved: { node: group.node, searchKeys: searchKeysByFile.get(actual) },
            });
          }
        }
        let imageBlock: string | null = null;
        const upfront = richtextMode === "normalize" ? await normalizeSettingsValues() : null;
        for (const { filename, keys, resolved } of passes) {
          const result = buildFileEntry(filename, keys, upfront, resolved);
          // An ambiguous key (text or image) blocks the WHOLE save, and so does
          // an image key that is missed or sits in an unreadable file: for these
          // a partial push is not acceptable (nothing has been written yet).
          if (result.ambiguousKeys && result.ambiguousKeys.length > 0) {
            imageBlock = result.ambiguousKeys.some((k) => imagePathKeys.has(k)) || imageBlock === "themeImageAmbiguous"
              ? "themeImageAmbiguous"
              : imageBlock ?? "themeTextAmbiguous";
          } else if (keys.some((k) => imagePathKeys.has(k)) && (result.error || result.missedKeys.some((k) => imagePathKeys.has(k)))) {
            imageBlock = imageBlock ?? "themeImageNotLocated";
          }
          if (result.error) {
            fileShopifyErrors.push(result.error);
            primarySaveIssues.push({ errorKey: "themeSaveFileUnreadable", detail: filename });
            failedPrimaryKeys.push(...keys);
            continue;
          }
          // A missed key means our stored old value no longer matches the theme
          // file (drifted content) — we could not locate it to replace, so it
          // cannot be saved. Report it instead of silently dropping it.
          if (result.missedKeys.length > 0) {
            // Logged at WARN with the file: this used to reach the log only as
            // the final summary line, which cannot tell a drifted value from a
            // value that lives in a different file than the one searched.
            logger.warn("[TEMPLATES] Old primary value not found in theme file", {
              context: "Templates",
              filename,
              missedKeys: result.missedKeys,
            });
            failedPrimaryKeys.push(...result.missedKeys);
            primarySaveErrors.push(
              `Could not locate the current value in the theme file for: ${result.missedKeys.slice(0, 5).join(", ")} (reload the content and try again)`
            );
            primarySaveIssues.push({ errorKey: "themeSaveNotLocated", ...issueFields(result.missedKeys) });
          }
          if (result.entry) {
            stagedKeys.push(...result.replacedKeys);
            filesToUpsert.push(result.entry);
            for (const [k, v] of result.pushedValues) pushedValueByKey.set(k, v);
          }
        }

        if (imageBlock) {
          logger.warn(
            imageBlock === "themeTextAmbiguous"
              ? "[TEMPLATES] Primary theme text save refused before any write (the same text appears in several places)"
              : "[TEMPLATES] Primary theme image save refused before any write",
            { context: "Templates", errorKey: imageBlock, imageKeys: [...imagePathKeys] },
          );
          return json({ success: false, errorKey: imageBlock, actionType: "updateContent" }, { status: 400 });
        }

        if (filesToUpsert.length > 0) {
          logger.info("[TEMPLATES] Pushing changes to Shopify via themeFilesUpsert", {
            context: "Templates",
            themeId,
            fileCount: filesToUpsert.length,
            filenames: filesToUpsert.map((f) => f.filename),
            richtextMode,
          });

          try {
            let { errors, upsertedFilenames } = await runUpsert(filesToUpsert);

            // AUTOFIX: Shopify rejected a settings_data.json richtext value for the
            // top-level-node rule. Re-normalize just that file and retry once.
            if (
              errors.length > 0 &&
              richtextMode === "autofix" &&
              errors.some(isRichtextTopLevelError) &&
              keysByFilename.has(SETTINGS_DATA_FILE)
            ) {
              logger.info("[TEMPLATES] Autofix: normalizing richtext settings and retrying upsert", {
                context: "Templates",
                errors,
              });
              const normalized = await normalizeSettingsValues();
              const rebuilt = normalized
                ? buildFileEntry(SETTINGS_DATA_FILE, keysByFilename.get(SETTINGS_DATA_FILE)!, normalized)
                : null;
              if (rebuilt?.entry) {
                const retryEntry = rebuilt.entry;
                const retryFiles = filesToUpsert.map((f) =>
                  f.filename === retryEntry.filename ? retryEntry : f
                );
                ({ errors, upsertedFilenames } = await runUpsert(retryFiles));
                // The retry wrote NORMALIZED values for the settings-data keys —
                // overwrite the raw first-pass values so the DB mirror matches the file.
                for (const [k, v] of rebuilt.pushedValues) pushedValueByKey.set(k, v);
              }
            }

            if (errors.length > 0) {
              logger.error("[TEMPLATES] themeFilesUpsert returned errors", { context: "Templates", errors });
              fileShopifyErrors.push(...errors);
              rawShopifyErrors.push(...errors);
              // Shopify rejected the batch — none of the staged keys persisted.
              failedPrimaryKeys.push(...stagedKeys);
              // Give richtext rejections a human-actionable hint (esp. in "error"
              // mode where we deliberately do not rewrite the merchant's HTML).
              if (errors.some(isRichtextTopLevelError)) {
                primarySaveErrors.push(
                  "This is a rich-text setting: every paragraph must be wrapped in a block (e.g. <p>…</p>). " +
                    "Enable automatic formatting under Settings → Rich-text formatting to fix this on save."
                );
                primarySaveIssues.push({ errorKey: "themeSaveRichtext" });
              }
            } else {
              logger.info("[TEMPLATES] themeFilesUpsert succeeded", {
                context: "Templates",
                upsertedFiles: upsertedFilenames,
              });
              // Confirmed persisted to Shopify — safe to mirror into the local DB.
              for (const k of stagedKeys) pushedPrimaryKeys.add(k);
            }
          } catch (upsertError) {
            const msg = upsertError instanceof Error ? upsertError.message : String(upsertError);
            logger.error("[TEMPLATES] themeFilesUpsert failed", { context: "Templates", error: msg });
            if (msg.includes("access") || msg.includes("scope") || msg.includes("permission")) {
              return json(
                {
                  success: false,
                  error: `Shopify rejected the theme update. You may need the Protected Scope Exemption for write_themes. Error: ${msg}`,
                  errors: [{ errorKey: "themeSaveScopeRejected", detail: msg }],
                },
                { status: 403 }
              );
            }
            fileShopifyErrors.push(msg);
            rawShopifyErrors.push(msg);
            failedPrimaryKeys.push(...stagedKeys);
          }
        }

        if (fileShopifyErrors.length > 0) {
          logger.error("[TEMPLATES] Shopify rejected part of the primary locale save", {
            context: "Templates",
            errors: fileShopifyErrors,
          });
          primarySaveErrors.push(...fileShopifyErrors);
          if (rawShopifyErrors.length > 0) {
            primarySaveIssues.push({ errorKey: "themeSaveShopifyRejected", detail: rawShopifyErrors.join("; ") });
          }
        }
      }
    }

    // STEP 2b: Update primary locale in local DB (translatableContent in ThemeContent)
    // Only mirror keys Shopify actually accepted (pushedPrimaryKeys); keys that
    // failed to push keep their old DB value so DB and storefront stay in sync.
    for (const group of themeGroups) {
      const content = (group.translatableContent as unknown) as TranslatableField[];
      let hasChanges = false;

      for (const item of content) {
        if (updatedFields[item.key] !== undefined && pushedPrimaryKeys.has(item.key)) {
          // Mirror the value that actually landed in the theme file (normalized by
          // autofix/normalize where applicable), NOT the raw submitted value — see
          // pushedValueByKey. Falls back to the raw value for keys that were pushed
          // without any rewrite.
          item.value = pushedValueByKey.get(item.key) ?? updatedFields[item.key];
          hasChanges = true;
        }
      }

      if (hasChanges) {
        // updateMany: the unique key now carries themeId, but group.resourceId is
        // already theme-specific, so (shop, resourceId, groupId) targets the right row.
        await db.themeContent.updateMany({
          where: {
            shop: session.shop,
            resourceId: group.resourceId,
            groupId: groupId,
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          data: { translatableContent: content as any, lastSyncedAt: new Date() },
        });
      }
    }

    // Delete translations for changed fields (they are now outdated).
    // Only invalidate translations for fields whose primary value actually
    // changed on Shopify — a field that failed to save still has matching
    // primary content, so its translations must not be dropped.
    // Merchant-switchable (Settings → Übersetzungen), failing OPEN.
    const { loadTranslationChangePolicy } = await import(
      "~/services/translations/translation-change-policy.server"
    );
    // Image / video settings never purge or re-translate their foreign values:
    // those are deliberate per-language choices, not translations of the original.
    const savedChangedFields = changedFields.filter((k) => pushedPrimaryKeys.has(k) && !keepForeignKeys.has(k));
    const changePolicy =
      savedChangedFields.length > 0 ? await loadTranslationChangePolicy(session.shop, db) : null;
    // Theme content is repaired by THIS save or by nothing: no sync and no
    // webhook in this app ever looks at a theme resource's translations. So
    // with auto-translate on the block further down replaces the stale values
    // and the deletion stands down — read through the policy, never written as
    // `false`, because which of the two switches applies is that module's
    // question. Without a known PRIMARY locale there is nothing to translate
    // FROM, so that case keeps deleting.
    // The locales are fetched FIRST, because the deletion decision depends on
    // whether the repair can actually run: standing the purge down and then
    // finding no locales left the stale theme translations live forever, on a
    // surface nothing else revisits. The product path was restructured for
    // exactly this.
    let themeForeignLocales: string[] = [];
    if (savedChangedFields.length > 0 && changePolicy?.autoTranslateExternalChanges) {
      try {
        const localesResponse = await admin.graphql(GET_SHOP_LOCALES);
        const localesData = await localesResponse.json();
        themeForeignLocales = (localesData.data?.shopLocales || [])
          .filter((l: { primary: boolean; published: boolean }) => !l.primary)
          .map((l: { locale: string }) => l.locale);
      } catch (localeError) {
        // Non-fatal: the primary push has already succeeded.
        logger.warn("[TEMPLATES] Could not load shop locales — falling back to the deletion", {
          context: "Templates",
          error: localeError instanceof Error ? localeError.message : String(localeError),
        });
      }
    }
    const retranslateTheme =
      !!changePolicy?.autoTranslateExternalChanges &&
      !!primaryLocale &&
      themeForeignLocales.length > 0;
    const purgeTheme =
      !!changePolicy &&
      (retranslateTheme
        ? changePolicy.purgeOnPrimaryChange
        : changePolicy.purgeUnreconciledSurfaces);
    if (savedChangedFields.length > 0) foreignRowsInvalidated = purgeTheme || retranslateTheme;
    if (savedChangedFields.length > 0 && purgeTheme) {
      logger.debug("[TEMPLATES] Deleting translations for changed fields", {
        context: "Templates",
        keysToDelete: savedChangedFields,
        groupId,
      });

      // STEP A: Delete from Shopify via translationsRemove
      const changedKeysByResource = new Map<string, string[]>();
      for (const key of savedChangedFields) {
        const resId = keyToResourceId.get(key) || resourceId;
        const existing = changedKeysByResource.get(resId) || [];
        existing.push(key);
        changedKeysByResource.set(resId, existing);
      }

      // The locale lookup is non-fatal: the primary push has already succeeded,
      // and a throw here must not turn it into a failed save. Without a known
      // locale list nothing is removed on Shopify, so nothing is deleted locally.
      let foreignLocales: string[] | null = null;
      try {
        const localesResponse = await admin.graphql(GET_SHOP_LOCALES);
        const localesData = await localesResponse.json();
        foreignLocales = (localesData.data?.shopLocales || [])
          .filter((l: { primary: boolean; published: boolean }) => !l.primary)
          .map((l: { locale: string }) => l.locale);
      } catch (localeError) {
        purgeWarnings.push("locales");
        logger.warn("[TEMPLATES] Could not load shop locales for the purge - translations kept", {
          context: "Templates",
          error: localeError instanceof Error ? localeError.message : String(localeError),
        });
      }

      // (resourceId, key, locale) triples whose Shopify removal is CONFIRMED -
      // the only rows that may be deleted locally.
      const confirmedRemovals: Array<{ resourceId: string; key: string; locale: string }> = [];

      if (foreignLocales && foreignLocales.length > 0) {
        // The MARKET overrides of these keys. Nothing re-translates one - every
        // repair in this app writes global rows only - so once the theme text
        // moves the override is as stale as the global row beside it, and a
        // theme string has nothing else that ever revisits it.
        try {
          const { purgeMarketOverrides } = await import(
            "~/services/translations/market-layer-purge.server"
          );
          const { themeTranslationMirror } = await import(
            "~/services/translations/stale-translation-sync.server"
          );
          const { ShopifyApiGateway } = await import("~/services/shopify-api-gateway.service");
          const marketGateway = new ShopifyApiGateway(admin, session.shop);
          for (const [resId, keys] of changedKeysByResource) {
            const marketOutcome = { failedKeys: new Set<string>() };
            try {
              await purgeMarketOverrides({
                gateway: marketGateway,
                mirror: themeTranslationMirror(session.shop, groupId, domain),
                refs: [{ resourceId: resId, resourceType: "OnlineStoreTheme" }],
                locales: foreignLocales,
                keys,
                context: "theme",
                outcome: marketOutcome,
              });
              for (const key of keys) if (!marketOutcome.failedKeys.has(key)) marketPurgedKeys.add(key);
            } catch (resourceMarketError) {
              // One resource failing must not hide the others' report.
              logger.warn("[TEMPLATES] Market-override purge failed for a resource - those rows stay", {
                context: "Templates",
                resourceId: resId,
                error: resourceMarketError instanceof Error ? resourceMarketError.message : String(resourceMarketError),
              });
            }
          }
        } catch (marketError) {
          logger.warn("[TEMPLATES] Market-override purge failed - those rows stay", {
            context: "Templates",
            error: marketError instanceof Error ? marketError.message : String(marketError),
          });
        }

        // Local rows per resource: a gap is only re-read where a local row
        // exists (a pair with no row has nothing to delete locally).
        let localRows: Array<{ resourceId: string; key: string; locale: string }> = [];
        let localRowsKnown = true;
        try {
          localRows = await db.themeTranslation.findMany({
            where: { shop: session.shop, groupId: groupId, key: { in: savedChangedFields }, domain: domain, marketId: "" },
            select: { resourceId: true, key: true, locale: true },
          });
        } catch (rowsError) {
          logger.warn("[TEMPLATES] Could not read local theme translations - every gap is re-read", {
            context: "Templates",
            error: rowsError instanceof Error ? rowsError.message : String(rowsError),
          });
          localRows = [];
          localRowsKnown = false;
        }

        for (const [resId, keys] of changedKeysByResource) {
          try {
            // Unknown local rows => undefined: every gap is re-read (an empty
            // Set would mean "no local row anywhere" and skip every re-read).
            const localPairs = localRowsKnown
              ? new Set(
                  localRows
                    .filter((row) => row.resourceId === resId)
                    .map((row) => `${row.locale}${LOCALE_KEY_SEP}${row.key}`),
                )
              : undefined;
            // One call for all locales, then the re-read ONLY for a locale with a
            // gap: Shopify echoes what it DELETED, so a DB-only row comes back
            // empty and would otherwise never be removable.
            const removal = await removeVerifiedWithGapReread(admin, resId, keys, foreignLocales, "", { localPairs });
            for (const locale of foreignLocales) {
              for (const key of keys) {
                if (removal.confirmedPairs.has(`${locale}${LOCALE_KEY_SEP}${key}`)) {
                  confirmedRemovals.push({ resourceId: resId, key, locale });
                }
              }
            }
            if (removal.unconfirmedPairs.length > 0) {
              purgeWarnings.push(resId);
              logger.warn("[TEMPLATES] Shopify did not confirm every removal - local rows kept", {
                context: "Templates",
                resourceId: resId,
                unconfirmed: removal.unconfirmedPairs.length,
                errors: removal.userErrors,
              });
            } else {
              logger.info("[TEMPLATES] Shopify translations removed", {
                context: "Templates",
                resourceId: resId,
                keyCount: keys.length,
                localeCount: foreignLocales.length,
              });
            }
          } catch (removeError) {
            purgeWarnings.push(resId);
            logger.warn("[TEMPLATES] translationsRemove failed - local rows kept", {
              context: "Templates",
              error: removeError instanceof Error ? removeError.message : String(removeError),
              resourceId: resId,
            });
          }
        }
      }

      // STEP B: Delete from local DB - ONLY the rows whose removal Shopify
      // confirmed. Global-scoped (marketId "") to mirror the global-only
      // removal: market overrides survive on both sides. With no foreign locale
      // at all there is nothing on Shopify to remove, so the rows go as before.
      try {
        if (foreignLocales && foreignLocales.length === 0) {
          const deleteResult = await db.themeTranslation.deleteMany({
            where: {
              shop: session.shop,
              groupId: groupId,
              key: { in: savedChangedFields },
              domain: domain,
              marketId: "",
              resourceId: { in: [...changedKeysByResource.keys()] },
            },
          });
          logger.debug("[TEMPLATES] Deleted translation entries", { context: "Templates", count: deleteResult.count });
        } else if (confirmedRemovals.length > 0) {
          const deleteResult = await db.themeTranslation.deleteMany({
            where: {
              shop: session.shop,
              groupId: groupId,
              domain: domain,
              marketId: "",
              OR: confirmedRemovals.map((c) => ({ resourceId: c.resourceId, key: c.key, locale: c.locale })),
            },
          });
          logger.debug("[TEMPLATES] Deleted translation entries", { context: "Templates", count: deleteResult.count });
        }
      } catch (deleteError) {
        purgeWarnings.push("local");
        logger.warn("[TEMPLATES] Local theme translation delete failed - rows stay", {
          context: "Templates",
          error: deleteError instanceof Error ? deleteError.message : String(deleteError),
        });
      }
      unconfirmedKeys = unconfirmedPurgeKeys(purgeWarnings, changedKeysByResource, savedChangedFields);
    } else {
      logger.debug("[TEMPLATES] No changedFields to delete translations for", { context: "Templates" });
    }

    // A foreign value that EQUALS the old original is not a deliberate
    // replacement but a copy of the original (it never differed): once the
    // original moves it is stale. Exactly those are removed - global and market,
    // echo-verified, a row only deleted locally where Shopify confirmed - and
    // every foreign value that differs from the old original stays. Known from
    // the local mirror (a copy written in Shopify's own editor and not synced
    // yet is not seen). The merchant's purge switch applies, like every purge.
    const pushedImageKeys = [...imagePathKeys].filter((k) => pushedPrimaryKeys.has(k));
    const allowedCopyResources = [
      ...new Set(
        pushedImageKeys
          .map((k) => keyToResourceId.get(k) || resourceId)
          .filter((resId) => {
            const themeOfResource = extractThemeIdFromResourceId(resId);
            return !selectedThemeId || !themeOfResource || themeOfResource === selectedThemeId;
          }),
      ),
    ];
    if (pushedImageKeys.length > 0 && allowedCopyResources.length > 0) {
      try {
        const imagePolicy = await loadTranslationChangePolicy(session.shop, db);
        if (imagePolicy.purgeUnreconciledSurfaces) {
          const rows: Array<{ resourceId: string; key: string; locale: string; marketId: string | null; value: string | null }> =
            await db.themeTranslation.findMany({
              where: {
                shop: session.shop,
                groupId,
                domain,
                key: { in: pushedImageKeys },
                // Only the resources of the saved keys, and only the selected
                // theme's rows (plus legacy ones with no theme): rows of OTHER
                // themes share the group id and must never be touched.
                resourceId: { in: allowedCopyResources },
                ...(selectedThemeId ? { OR: [{ themeId: selectedThemeId }, { themeId: "" }] } : {}),
              },
              select: { resourceId: true, key: true, locale: true, marketId: true, value: true },
            });
          const isOldOriginal = (row: { key: string; value: string | null }) =>
            typeof row.value === "string" && row.value.trim() === (oldImageRefByKey.get(row.key) ?? "").trim();
          const globalOf = (row: { resourceId: string; key: string; locale: string }) =>
            rows.find((r) => r.resourceId === row.resourceId && r.key === row.key && r.locale === row.locale && !(r.marketId ?? ""));
          const staleCopies = rows.filter((row) => {
            if (row.locale === primaryLocale || !allowedCopyResources.includes(row.resourceId) || !isOldOriginal(row)) return false;
            if (!(row.marketId ?? "")) return true;
            // A market copy goes only where its locale's global value is absent
            // or is a copy too: otherwise the market would fall back to a global
            // replacement nobody chose for it.
            const global = globalOf(row);
            return !global || isOldOriginal(global);
          });
          const byLayer = new Map<string, { resourceId: string; locale: string; marketId: string; keys: string[] }>();
          for (const row of staleCopies) {
            const marketId = row.marketId ?? "";
            const id = [row.resourceId, row.locale, marketId].join("|");
            const entry = byLayer.get(id) ?? { resourceId: row.resourceId, locale: row.locale, marketId, keys: [] };
            entry.keys.push(row.key);
            byLayer.set(id, entry);
          }
          for (const layer of byLayer.values()) {
            try {
              const removal = await removeVerifiedWithGapReread(admin, layer.resourceId, layer.keys, [layer.locale], layer.marketId, {
                localPairs: new Set(layer.keys.map((k) => `${layer.locale}${LOCALE_KEY_SEP}${k}`)),
              });
              const confirmed = layer.keys.filter((k) => removal.confirmedPairs.has(`${layer.locale}${LOCALE_KEY_SEP}${k}`));
              if (confirmed.length > 0) {
                for (const k of confirmed) removedImageCopies.push({ key: k, locale: layer.locale, marketId: layer.marketId });
                await db.themeTranslation.deleteMany({
                  where: {
                    shop: session.shop,
                    groupId,
                    domain,
                    resourceId: layer.resourceId,
                    locale: layer.locale,
                    marketId: layer.marketId,
                    key: { in: confirmed },
                    // Same theme scope as the findMany above.
                    ...(selectedThemeId ? { OR: [{ themeId: selectedThemeId }, { themeId: "" }] } : {}),
                  },
                });
              }
              if (removal.unconfirmedPairs.length > 0) {
                purgeWarnings.push(layer.resourceId);
                unconfirmedKeys.push(...layer.keys.filter((k) => !confirmed.includes(k)));
              }
            } catch (layerError) {
              purgeWarnings.push(layer.resourceId);
              unconfirmedKeys.push(...layer.keys);
              logger.warn("[TEMPLATES] Removing stale copies of the old original image failed - rows kept", {
                context: "Templates",
                error: layerError instanceof Error ? layerError.message : String(layerError),
              });
            }
          }
        }
      } catch (copyError) {
        purgeWarnings.push("local");
        logger.warn("[TEMPLATES] Stale image copies could not be looked up - rows kept", {
          context: "Templates",
          error: copyError instanceof Error ? copyError.message : String(copyError),
        });
      }
    }

    // …or REPLACE them. One group for the whole save: a theme group's keys can
    // sit on several theme resources, which is exactly the shape the repair is
    // generic over — one Task row, one batched detection, one AI request per
    // locale (chunked). Best-effort: the primary push has already succeeded, so
    // nothing here may fail the save.
    if (savedChangedFields.length > 0 && retranslateTheme) {
      try {
        const foreignLocales = themeForeignLocales;

        {
          const { reconcileAfterPrimarySave, themeTranslationMirror } = await import(
            "~/services/translations/stale-translation-sync.server"
          );
          const outcome = await reconcileAfterPrimarySave({
            client: admin,
            shop: session.shop,
            // The GROUP is the theme group the merchant saved; each key names
            // the theme resource its translation actually lives on.
            resourceId,
            resourceType: "OnlineStoreTheme",
            // The AI prompt comes from `translateAs`; this only decides the
            // Task BADGE, which must say "templates" and not "page". The row
            // gets no LINK either way: the Tasks page derives that from the
            // GID, and a theme group is not an item this app selects by id
            // (`task-deep-link.shared.ts` answers null for it).
            contentKind: "page",
            taskResourceType: "templates",
            resourceTitle: themeGroups?.find((g) => g.groupId === groupId)?.groupName || groupId,
            // §5.2 cross-theme guard, the same one the foreign REGISTER path
            // above applies: a stale or mis-scoped resource id would otherwise
            // have translations written into a FOREIGN theme by this path while
            // the sibling path in the very same request refuses the identical
            // write. Theme-agnostic resources (no embedded theme id) and an
            // unset selection are allowed, exactly as there.
            changed: savedChangedFields
              .map((key) => ({
                resourceId: keyToResourceId.get(key) || resourceId,
                resourceType: "OnlineStoreTheme",
                key,
                // A theme write lands in a FILE and is re-indexed afterwards,
                // so the repair's read-back can still answer with the previous
                // text. Naming what we pushed lets it tell that apart from a
                // value it may translate — the normalised one, which is what
                // the file actually holds.
                expectedValue: pushedValueByKey.get(key) ?? updatedFields[key],
              }))
              .filter((entry) => {
                const entryThemeId = extractThemeIdFromResourceId(entry.resourceId);
                if (!selectedThemeId || !entryThemeId || entryThemeId === selectedThemeId) {
                  return true;
                }
                logger.error("[TEMPLATES] Cross-theme re-translation blocked", {
                  context: "Templates",
                  resourceId: entry.resourceId,
                  entryThemeId,
                  selectedThemeId,
                });
                return false;
              }),
            foreignLocales,
            policy: changePolicy!,
            mirror: themeTranslationMirror(session.shop, groupId, domain),
            // The drift sweep watches theme texts on a primary baseline of
            // their own (the `theme` domain only: the other rubrics have no
            // primary save here at all).
            valueBaseline: domain === "theme",
            translateAs: {
              kind: "values",
              context: "storefront theme texts",
              sourceLocale: primaryLocale,
            },
          });
          // Detached, so its Task id is the page's only handle on it. Theme
          // content has no webhook and no sync-side detection, so without this
          // nothing at all would tell the editor the new texts had landed.
          if (outcome.taskId) retranslationTaskIds.push(outcome.taskId);
          // The repair purged the market layer itself (auto-translate path).
          for (const key of outcome.marketPurgedKeys ?? []) marketPurgedKeys.add(key);
        }
      } catch (retranslateError) {
        logger.warn("[TEMPLATES] Theme re-translation failed — translations kept", {
          context: "Templates",
          groupId,
          error: retranslateError instanceof Error ? retranslateError.message : String(retranslateError),
        });
      }
    }

    // Surface any primary fields that did NOT reach Shopify. Without this the
    // handler would fall through to success: true while the storefront kept the
    // old value — the silent-save bug on Theme-Standardinhalte (locale content).
    if (failedPrimaryKeys.length > 0 || primarySaveErrors.length > 0) {
      const message =
        primarySaveErrors.length > 0
          ? primarySaveErrors.join("; ")
          : `Some fields could not be saved to Shopify: ${failedPrimaryKeys.slice(0, 5).join(", ")}`;
      logger.error("[TEMPLATES] Primary locale save did not fully persist to Shopify", {
        context: "Templates",
        failedPrimaryKeys,
        pushedCount: pushedPrimaryKeys.size,
      });
      return json(
        {
          success: false,
          error: message,
          // Structured issues for the client to render in the merchant's
          // language; `error` stays as the English fallback.
          errors: primarySaveIssues.length > 0 ? primarySaveIssues : [{ errorKey: "themeSaveSomeFailed", ...issueFields(failedPrimaryKeys) }],
          actionType: "updateContent",
          // The repair above has already started for the keys that DID land, so
          // its ids travel even on this branch. Dropping them left a run
          // nothing would ever wait for, on the one surface with neither a
          // webhook nor a sync to notice later.
          retranslationTaskIds: collectRetranslationTaskIds(retranslationTaskIds),
          ...(removedImageCopies.length > 0 ? { removedImageCopies } : {}),
        },
        { status: 500 }
      );
    }
  } else {
    // Update translations: batch upsert non-empty values, delete cleared values
    const skippedSet = new Set(skippedKeys);
    const failedDeleteSet = new Set(failedDeleteKeys);

    const entriesToUpsert = Object.entries(updatedFields).filter(
      ([key, value]) => value !== "" && !skippedSet.has(key)
    );
    const keysToDelete = Object.entries(updatedFields)
      .filter(([key, value]) => value === "" && !failedDeleteSet.has(key))
      .map(([key]) => key);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const dbOps: any[] = [];

    for (const [key, value] of entriesToUpsert) {
      const keyResId = keyToResourceId.get(key) || resourceId;
      const keyThemeId = extractThemeIdFromResourceId(keyResId) ?? "";
      // Claim the resource the merchant just translated, on the GLOBAL layer
      // only: a detached theme re-translation writes global rows, so a MARKET
      // override edit can never collide with it — and aborting the run over one
      // would leave its remaining entries in neither list, on a surface nothing
      // else revisits.
      if (!marketId) markTranslationSaved(keyResId);
      dbOps.push(
        db.themeTranslation.upsert({
          where: {
            shop_resourceId_groupId_key_locale_themeId_marketId: {
              shop: session.shop,
              resourceId: keyResId,
              groupId: groupId,
              key: key,
              locale: locale,
              themeId: keyThemeId,
              marketId,
            },
          },
          update: { value: value, updatedAt: new Date() },
          create: {
            shop: session.shop,
            groupId: groupId,
            resourceId: keyResId,
            themeId: keyThemeId,
            domain: domain,
            locale: locale,
            key: key,
            value: value,
            marketId,
          },
        })
      );
    }

    if (keysToDelete.length > 0) {
      dbOps.push(
        db.themeTranslation.deleteMany({
          where: {
            shop: session.shop,
            groupId: groupId,
            locale: locale,
            domain: domain,
            marketId,
            // Scoped by the resource each key lives on: the same key on
            // another theme's resource is not this save's to delete.
            OR: keysToDelete.map((key) => ({ resourceId: keyToResourceId.get(key) || resourceId, key })),
          },
        })
      );
    }

    if (dbOps.length > 0) {
      await db.$transaction(dbOps);
    }

    if (shopifyErrors.length > 0) {
      return json(
        {
          success: false,
          error: `Some translations could not be saved to Shopify: ${shopifyErrors.join("; ")}`,
          actionType: "updateContent",
        },
        { status: 500 }
      );
    }
  }

  return json({
    success: true,
    actionType: "updateContent",
    retranslationTaskIds: collectRetranslationTaskIds(retranslationTaskIds),
    // Foreign copies of the old original image that were removed: the page drops
    // exactly these layers from its cache.
    ...(removedImageCopies.length > 0 ? { removedImageCopies } : {}),
    ...(marketPurgedKeys.size > 0 ? { marketPurgedKeys: [...marketPurgedKeys] } : {}),
    ...(foreignRowsInvalidated ? {} : { foreignRowsInvalidated: false }),
    // A foreign save names the layer it wrote (group, locale, market; "" =
    // global) and the values, an empty one being a clear. The page updates its
    // own cache from this and from nothing else: it used to address rows by key
    // alone, so a market save overwrote the global row and the reverse.
    ...(locale !== primaryLocale
      ? { savedLayer: { groupId, locale, marketId, values: { ...updatedFields } } }
      : {}),
    // The primary write succeeded; these translations could not be confirmed
    // removed on Shopify and were kept.
    ...(purgeWarnings.length > 0 ? { warnings: ["translationPurgeUnconfirmed"], unconfirmedPurge: purgeWarnings, unconfirmedPurgeKeys: unconfirmedKeys } : {}),
  });
}
