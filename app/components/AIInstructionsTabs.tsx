import { useState, useEffect } from "react";
import { BlockStack, Text, Button, InlineStack, Card, TextField, ChoiceList, Banner, Select } from "@shopify/polaris";
import { AIInstructionFieldGroup } from "./AIInstructionFieldGroup";
import { SaveDiscardButtons } from "./SaveDiscardButtons";
import { ToggleRow } from "./ToggleRow";
import {
  AI_IMAGES_PER_REQUEST_MAX,
  AI_IMAGES_PER_REQUEST_MIN,
  clampImagesPerRequest,
} from "../services/ai/vision-policy.shared";
import { HelpTooltip } from "./HelpTooltip";
import { FieldLabel } from "./unified/FieldChrome";
import { SettingsGlossaryTab, type GlossaryEntryDto, type GlossaryShopLocale } from "./SettingsGlossaryTab";
import {
  getDefaultInstructions,
  getDefaultForField,
  DEFAULT_GENERAL_INSTRUCTIONS,
  type EntityType
} from "../constants/aiInstructionsDefaults";
import type { FetcherWithComponents } from "react-router";
import { useI18n } from "../contexts/I18nContext";
import { taskErrorText } from "../utils/task-error-text";
import { meetsPlan, type Plan } from "../utils/planUtils";
import { PLAN_DISPLAY_NAMES } from "../config/plans";
import { AUTO_TRANSLATE_MIN_PLAN } from "../services/translations/translation-change-policy.shared";

interface Instructions {
  // General (Writing Style Instructions)
  writingStyleInstructions: string;
  // General (Format Instructions)
  formatPreserveInstructions: string;
  // General (Translate Instructions)
  translateInstructions: string;

  // Products
  productTitleFormat: string;
  productTitleInstructions: string;
  productDescriptionFormat: string;
  productDescriptionInstructions: string;
  productHandleFormat: string;
  productHandleInstructions: string;
  productSeoTitleFormat: string;
  productSeoTitleInstructions: string;
  productMetaDescFormat: string;
  productMetaDescInstructions: string;
  productAltTextFormat: string;
  productAltTextInstructions: string;

  // Collections
  collectionTitleFormat: string;
  collectionTitleInstructions: string;
  collectionDescriptionFormat: string;
  collectionDescriptionInstructions: string;
  collectionHandleFormat: string;
  collectionHandleInstructions: string;
  collectionSeoTitleFormat: string;
  collectionSeoTitleInstructions: string;
  collectionMetaDescFormat: string;
  collectionMetaDescInstructions: string;

  // Blogs
  blogTitleFormat: string;
  blogTitleInstructions: string;
  blogDescriptionFormat: string;
  blogDescriptionInstructions: string;
  blogHandleFormat: string;
  blogHandleInstructions: string;
  blogSeoTitleFormat: string;
  blogSeoTitleInstructions: string;
  blogMetaDescFormat: string;
  blogMetaDescInstructions: string;

  // Pages
  pageTitleFormat: string;
  pageTitleInstructions: string;
  pageDescriptionFormat: string;
  pageDescriptionInstructions: string;
  pageHandleFormat: string;
  pageHandleInstructions: string;
  pageSeoTitleFormat: string;
  pageSeoTitleInstructions: string;
  pageMetaDescFormat: string;
  pageMetaDescInstructions: string;

  // Policies
  policyDescriptionFormat: string;
  policyDescriptionInstructions: string;
}

interface AIInstructionsTabsProps {
  instructions: Instructions;
  fetcher: FetcherWithComponents<any>;
  readOnly?: boolean;
  onHasChangesChange?: (hasChanges: boolean) => void;
  // Glossary — rendered inside the "Übersetzungen" sub-section.
  glossaryEntries: GlossaryEntryDto[];
  shopLocales: GlossaryShopLocale[];
  primaryShopLocale: string;
  onGlossaryHasChangesChange?: (hasChanges: boolean) => void;
  // AISettings.translationMode — "exact" preserves source length,
  // "seo_optimized" tells the AI to paraphrase within SEO caps. Saved as part
  // of the same "saveInstructions" submit so a single button covers the
  // entire Translations sub-section.
  translationMode: "exact" | "seo_optimized";
  /**
   * AISettings.keywordAwareTranslation — whether a translation is phrased so
   * the TARGET locale's own tracked keyword survives, instead of being a
   * literal rendering of the primary text.
   */
  keywordAwareTranslation: boolean;
  /**
   * AISettings.translationPurgeOnPrimaryChange — whether a changed or CLEARED
   * primary value deletes its foreign translations (everywhere: both editors,
   * and the sync that notices a change made outside this app).
   */
  translationPurgeOnPrimaryChange: boolean;
  /**
   * AISettings.autoTranslateExternalChanges (Max) — re-translate instead of
   * only deleting when the primary text changed. The column name says
   * "External" for historic reasons: it reaches an in-app change too, whenever
   * the purge switch is off (with the purge on, that change's translations are
   * already gone before any sync runs).
   */
  autoTranslateExternalChanges: boolean;
  /**
   * AISettings.autoTranslateHandles (Max) — the sub-decision under the switch
   * above: may that re-translation also rewrite a URL handle? Stored on its
   * own, so switching the parent off to try something does not discard it; the
   * server ANDs the two on every read.
   */
  autoTranslateHandles: boolean;
  /**
   * AISettings.autoTranslateDailyLimit (Max) — the merchant's OPTIONAL daily
   * limit on first automatic translations. `null` = no limit.
   */
  autoTranslateDailyLimit: number | null;
  /** The retry list, summarised (translation-retry.server.ts). */
  autoTranslateRetrySummary?: {
    pending: number;
    exhausted: number;
    exhaustedItems: Array<{ resourceType: string; resourceTitle: string | null; resourceId: string; lastError: string | null }>;
  } | null;
  /** Drives the Max gate on the auto-translate switch. */
  subscriptionPlan: Plan;
  /**
   * AISettings.sendImagesToAI — may the AI LOOK at the shop's images? ONE
   * answer for the whole app; it used to be a per-session checkbox in the
   * content editor's toolbar, a second one in the create dialog, and a
   * hardcoded `false` in the alt-text path the image manager posts to.
   */
  sendImagesToAI: boolean;
  /** AISettings.aiImagesPerRequest — how many of them one generation carries. */
  aiImagesPerRequest: number;
}

export function AIInstructionsTabs({
  instructions,
  fetcher,
  readOnly = false,
  onHasChangesChange,
  glossaryEntries,
  shopLocales,
  primaryShopLocale,
  onGlossaryHasChangesChange,
  translationMode,
  keywordAwareTranslation,
  translationPurgeOnPrimaryChange,
  autoTranslateExternalChanges,
  autoTranslateHandles,
  autoTranslateDailyLimit,
  autoTranslateRetrySummary,
  subscriptionPlan,
  sendImagesToAI,
  aiImagesPerRequest,
}: AIInstructionsTabsProps) {
  const { t } = useI18n();
  const [subSection, setSubSection] = useState<"content" | "translations">("content");
  const [selectedTab, setSelectedTab] = useState(0);
  const [localInstructions, setLocalInstructions] = useState<Instructions>(instructions);
  const [localTranslationMode, setLocalTranslationMode] = useState<"exact" | "seo_optimized">(translationMode);
  const [localKeywordAware, setLocalKeywordAware] = useState(keywordAwareTranslation);
  const [localPurgeOnChange, setLocalPurgeOnChange] = useState(translationPurgeOnPrimaryChange);
  const [localAutoTranslateExternal, setLocalAutoTranslateExternal] = useState(
    autoTranslateExternalChanges,
  );
  const [localAutoTranslateHandles, setLocalAutoTranslateHandles] = useState(
    autoTranslateHandles,
  );
  /** The limit as the merchant TYPES it: "" = no limit. A draft like every
   *  other setting here — saved only by the Save button. */
  const storedDailyLimit = autoTranslateDailyLimit == null ? "" : String(autoTranslateDailyLimit);
  const [localDailyLimit, setLocalDailyLimit] = useState(storedDailyLimit);
  // The auto-translate switch stays VISIBLE on every plan (hiding it would
  // read as "this app cannot do that") and is greyed out below Max, with the
  // required tier named underneath.
  const canAutoTranslateExternal = meetsPlan(subscriptionPlan, AUTO_TRANSLATE_MIN_PLAN);
  /** Auto-translation is on AND allowed — the state in which it supersedes the
   *  deletion switch (loadTranslationChangePolicy enforces the same). */
  const autoTranslateActive = canAutoTranslateExternal && localAutoTranslateExternal;
  /**
   * The vision pair waits for the Save button, like every other setting in
   * this app — nothing here is persisted by the act of clicking it.
   *
   * What it does NOT share with the rest of the card is its ACTION. Two
   * constraints force that. Free and Basic see this card `readOnly` (they use
   * the default instructions) and this switch has to stay reachable there,
   * because it was a checkbox in the content editor's toolbar on every plan
   * before it moved here — so the Save button is rendered for it even when the
   * texts are locked. And `saveInstructions` writes `data.<field> || null` for
   * every instruction it knows: a save fired from that read-only card would
   * blank the lot. `saveAiVision` sends two fields and touches nothing else.
   */
  const [localSendImages, setLocalSendImages] = useState(sendImagesToAI);
  const [localImagesPerRequest, setLocalImagesPerRequest] = useState(
    clampImagesPerRequest(aiImagesPerRequest),
  );
  const visionChanged =
    localSendImages !== sendImagesToAI ||
    localImagesPerRequest !== clampImagesPerRequest(aiImagesPerRequest);

  /**
   * ONE request per Save, on the page's own fetcher — never two.
   *
   * Two submits on one fetcher abort each other (`router.fetch` starts with
   * `abortFetcher`), two fetchers racing two `AISettings` upserts collide on
   * the unique key when the shop has no row yet, and the settings route toasts
   * and reports errors off the SHARED fetcher only, so anything sent on a
   * private one succeeds and fails in silence.
   *
   * So: where the instruction texts are editable, the vision fields ride along
   * in that submit like the translation knobs already do. Where they are not
   * (Free and Basic see this card read-only), the narrow `saveAiVision` action
   * goes out ALONE — `saveInstructions` writes `data.<field> || null` for every
   * instruction it knows, so a save fired from a read-only card would blank
   * the lot.
   */
  const appendVision = (formData: FormData) => {
    formData.append("sendImagesToAI", String(localSendImages));
    formData.append("aiImagesPerRequest", String(localImagesPerRequest));
  };
  /** Only when they actually changed: this state is seeded at mount and never
   *  re-synced, so an instructions-only save that carried it would revert a
   *  vision change made in another tab. Absent ⇒ the action leaves it alone. */
  const appendVisionIfChanged = (formData: FormData) => {
    if (visionChanged) appendVision(formData);
  };

  const [htmlModes, setHtmlModes] = useState<Record<string, "html" | "rendered">>({});

  const tabs = [
    {
      id: 'general',
      content: t.settings.tabGeneral || 'General',
      panelID: 'general-panel',
    },
    {
      id: 'products',
      content: t.settings.tabProducts,
      panelID: 'products-panel',
    },
    {
      id: 'collections',
      content: t.settings.tabCollections,
      panelID: 'collections-panel',
    },
    {
      id: 'blogs',
      content: t.settings.tabBlogs,
      panelID: 'blogs-panel',
    },
    {
      id: 'pages',
      content: t.settings.tabPages,
      panelID: 'pages-panel',
    },
    {
      id: 'policies',
      content: t.settings.tabPolicies,
      panelID: 'policies-panel',
    },
  ];

  const currentEntityType = tabs[selectedTab].id as EntityType;

  const handleFieldChange = (field: string, value: string) => {
    if (readOnly) return; // Prevent changes in read-only mode
    setLocalInstructions({ ...localInstructions, [field]: value });
  };

  // Map full field names (e.g., 'productTitleFormat') to EntityInstructions keys (e.g., 'titleFormat')
  const getEntityFieldName = (fullFieldName: string, entityType: EntityType): string => {
    const prefix = entityType === 'products' ? 'product' :
                   entityType === 'collections' ? 'collection' :
                   entityType === 'blogs' ? 'blog' :
                   entityType === 'pages' ? 'page' : 'policy';

    // Remove prefix to get the field name: 'productTitleFormat' -> 'TitleFormat'
    const withoutPrefix = fullFieldName.replace(new RegExp(`^${prefix}`, 'i'), '');

    // Lowercase first letter: 'TitleFormat' -> 'titleFormat'
    return withoutPrefix.charAt(0).toLowerCase() + withoutPrefix.slice(1);
  };

  const handleResetFormatField = (formatField: string, entityType: EntityType) => {
    const entityFieldName = getEntityFieldName(formatField, entityType);
    const defaultValue = getDefaultForField(entityType, entityFieldName as any);
    setLocalInstructions({ ...localInstructions, [formatField]: defaultValue });
  };

  const handleResetInstructionsField = (instructionsField: string, entityType: EntityType) => {
    const entityFieldName = getEntityFieldName(instructionsField, entityType);
    const defaultValue = getDefaultForField(entityType, entityFieldName as any);
    setLocalInstructions({ ...localInstructions, [instructionsField]: defaultValue });
  };

  const handleResetAll = () => {
    const defaults = getDefaultInstructions(currentEntityType);
    setLocalInstructions({ ...localInstructions, ...defaults });
  };

  const handleSave = () => {
    // A limit the server would refuse is not sent — the field already says why.
    if (dailyLimitChanged && dailyLimitInvalid) return;
    /**
     * A vision-only change goes out NARROW, on every plan.
     *
     * `localInstructions` is seeded once when this card mounts and never
     * re-synced from props, so a `saveInstructions` fired for the vision
     * switch would write whatever texts this tab was opened with — over
     * anything a second tab or another device has stored since. On the
     * read-only plans it is worse still: those texts are the DEFAULTS the
     * merchant is merely being shown.
     */
    if (readOnly || !instructionsChanged) {
      if (!visionChanged) return;
      const visionOnly = new FormData();
      visionOnly.append("actionType", "saveAiVision");
      appendVision(visionOnly);
      fetcher.submit(visionOnly, { method: "POST" });
      return;
    }

    const formData = new FormData();
    formData.append("actionType", "saveInstructions");
    appendVisionIfChanged(formData);

    // ONLY what changed, field by field. This card's state is seeded once at
    // mount and never re-synced (CLAUDE.md, "Field chrome"), so sending every
    // value wrote this tab's stale copies over anything a second tab stored
    // since — a switch-only save reverted another tab's instruction edits and
    // its switches with it. The server writes only the fields it is sent.
    for (const key of changedInstructionKeys) {
      formData.append(key, localInstructions[key] ?? "");
    }
    // Translation mode and the knobs of the Translations sub-section ride on
    // the same save, so one button covers the whole sub-section — each only
    // when it changed, for the same reason.
    if (localTranslationMode !== translationMode) {
      formData.append("translationMode", localTranslationMode);
    }
    if (localKeywordAware !== keywordAwareTranslation) {
      formData.append("keywordAwareTranslation", String(localKeywordAware));
    }
    // The merchant's OWN choice is stored, not the value the card currently
    // displays: while auto-translate is on the server resolves the deletion to
    // off anyway, and persisting that resolved `false` would silently discard
    // their preference — switching auto-translate back off later would leave
    // them with neither behaviour and no hint why.
    if (localPurgeOnChange !== translationPurgeOnPrimaryChange) {
      formData.append("translationPurgeOnPrimaryChange", String(localPurgeOnChange));
    }
    // Never claim the Max feature from a plan that cannot have it — the
    // change flags are false there, so nothing is sent at all.
    if (autoTranslateExternalChanged) {
      formData.append("autoTranslateExternalChanges", String(localAutoTranslateExternal));
    }
    // The sub-decision is stored as the merchant LEFT it: the server resolves
    // it against the parent on every read. Sent only while the parent is on in
    // this draft — with it off the switch shows its resolved "off", and a save
    // must not store an answer the screen does not show.
    if (autoTranslateHandlesChanged) {
      formData.append("autoTranslateHandles", String(localAutoTranslateHandles));
    }
    if (dailyLimitChanged) {
      formData.append("autoTranslateDailyLimit", localDailyLimit.trim());
    }

    fetcher.submit(formData, { method: "POST" });
  };

  const handleToggleHtmlMode = (fieldName: string) => {
    setHtmlModes((prev) => ({
      ...prev,
      [fieldName]: prev[fieldName] === "html" ? "rendered" : "html",
    }));
  };

  // Check if there are unsaved changes (instructions OR translation mode).
  // Per KEY, because the save sends exactly these and nothing else.
  const changedInstructionKeys = Object.keys({ ...instructions, ...localInstructions }).filter(
    (key) =>
      ((localInstructions as unknown as Record<string, string | undefined>)[key] ?? "") !==
      ((instructions as unknown as Record<string, string | undefined>)[key] ?? ""),
  ) as Array<keyof typeof localInstructions>;
  const autoTranslateExternalChanged =
    canAutoTranslateExternal && localAutoTranslateExternal !== autoTranslateExternalChanges;
  // Only while the parent is on in the draft: with it off the child renders
  // its resolved "off", and a lit save bar over no visible difference is a
  // change the merchant cannot see (and would store blind).
  const autoTranslateHandlesChanged =
    autoTranslateActive && localAutoTranslateHandles !== autoTranslateHandles;
  // Same rule as the handle switch: only while the parent is on in the draft.
  const dailyLimitChanged = autoTranslateActive && localDailyLimit.trim() !== storedDailyLimit;
  // "" (no limit) or a whole number of at least 1 — the server refuses the
  // rest, and the field says so before the merchant presses Save.
  const dailyLimitInvalid = localDailyLimit.trim() !== "" && !(/^\d{1,7}$/.test(localDailyLimit.trim()) && Number(localDailyLimit.trim()) >= 1);
  const instructionsChanged =
    changedInstructionKeys.length > 0 ||
    localTranslationMode !== translationMode ||
    localKeywordAware !== keywordAwareTranslation ||
    localPurgeOnChange !== translationPurgeOnPrimaryChange ||
    autoTranslateExternalChanged ||
    autoTranslateHandlesChanged ||
    dailyLimitChanged;
  const hasChanges = instructionsChanged || visionChanged;

  // Propagate hasChanges to parent component
  useEffect(() => {
    if (onHasChangesChange) {
      onHasChangesChange(hasChanges);
    }
  }, [hasChanges, onHasChangesChange]);

  const handleDiscard = () => {
    setLocalInstructions(instructions);
    setLocalTranslationMode(translationMode);
    setLocalKeywordAware(keywordAwareTranslation);
    setLocalPurgeOnChange(translationPurgeOnPrimaryChange);
    setLocalAutoTranslateExternal(autoTranslateExternalChanges);
    setLocalAutoTranslateHandles(autoTranslateHandles);
    setLocalDailyLimit(storedDailyLimit);
    setLocalSendImages(sendImagesToAI);
    setLocalImagesPerRequest(clampImagesPerRequest(aiImagesPerRequest));
  };

  return (
    <BlockStack gap="400">
    <Card>
      <BlockStack gap="500">
        {/* Header with Title and Save/Discard Buttons */}
        <InlineStack align="space-between" blockAlign="center" wrap={false}>
          <Text as="h2" variant="headingLg">
            {t.settings.aiInstructions}
          </Text>
          {(!readOnly || visionChanged) && (
            <SaveDiscardButtons
              hasChanges={hasChanges}
              onSave={handleSave}
              onDiscard={handleDiscard}
              saveText={t.products?.saveChanges || "Änderungen speichern"}
              discardText={t.content?.discardChanges || "Verwerfen"}
              // Explicit rather than `action` + `fetcherFormData`: that pair
              // compares `formData.get("action")`, and this card posts its
              // discriminator as `actionType` — so it never matched and the
              // Save button never disabled. It also has to cover BOTH submits,
              // since the vision pair goes through its own fetcher.
              isSavingCurrentItem={
                fetcher.state !== "idle" &&
                (fetcher.formData?.get("actionType") === "saveInstructions" ||
                  fetcher.formData?.get("actionType") === "saveAiVision")
              }
            />
          )}
        </InlineStack>

        {/* Description */}
        <Text as="p" variant="bodyMd" tone="subdued">
          {readOnly
            ? t.settings.defaultInstructionsReadOnly
            : t.settings.aiInstructionsDescription
          }
        </Text>

        {/* Top-level sub-section switch: "Inhalte erstellen" | "Übersetzungen".
            Content generation shows the entity tab strip; translations shows
            only the Translate Instructions block (and Glossary below the card). */}
        <div style={{ borderBottom: "1px solid #e1e3e5" }}>
          <InlineStack gap="0">
            {(["content", "translations"] as const).map((section) => {
              const isActive = subSection === section;
              const label = section === "content"
                ? (t.settings.subtabContentGeneration || "Inhalte erstellen")
                : (t.settings.subtabTranslations || "Übersetzungen");
              return (
                <button
                  key={section}
                  onClick={() => setSubSection(section)}
                  style={{
                    padding: "0.75rem 1.25rem",
                    background: "none",
                    border: "none",
                    borderBottom: isActive ? "3px solid #008060" : "3px solid transparent",
                    marginBottom: "-1px",
                    cursor: "pointer",
                  }}
                >
                  <Text
                    as="span"
                    variant="bodyMd"
                    fontWeight={isActive ? "bold" : "regular"}
                    tone={isActive ? "base" : "subdued"}
                  >
                    {label}
                  </Text>
                </button>
              );
            })}
          </InlineStack>
        </div>

              {/* Content sub-section only. Not a layout preference: the
            "translations" sub-section mounts SettingsGlossaryTab, which brings
            its OWN `ui-save-bar`, and only one can be visible — a dirty
            glossary next to a flipped switch here would leave one of the two
            drafts with no way to save. */}
        {subSection === "content" && (
          <>
          {/* Vision — FIRST, above everything this card holds: it decides what
              the AI can SEE, which outranks how it is told to write. One answer
              for the whole app; every surface that generates text or an alt text
              reads it server-side.

              OUTSIDE the read-only wrapper below on purpose. That wrapper sets
              `pointerEvents: none` for Free and Basic (they use the default
              instructions), and this pair is a capability those plans had on
              every plan while it was a checkbox in the editor's toolbar — inside
              it, the switch was simply unclickable there. Being outside also
              means it shows in both sub-sections, which is right for a setting
              that is neither about writing nor about translating specifically. */}
                <div style={{ padding: "1rem", background: "#f6f6f7", borderRadius: "8px" }}>
                  <BlockStack gap="400">
                    {/* No ❓ on the heading: the switch below carries the
                        explanation, and two question marks in one small card
                        are two places to look for one answer. */}
                    <Text as="h3" variant="headingMd">
                      {t.settings.aiVisionHeading || "Images"}
                    </Text>
                    <ToggleRow
                      layout="inline"
                      label={t.settings.aiVisionToggle || "Let the AI look at the images"}
                      help={t.settings.aiVisionHelp}
                      checked={localSendImages}
                      onChange={setLocalSendImages}
                    />
                    {/* Offered only once vision is ON: "how many of nothing"
                        is not a question, and a live control under a switch
                        that is off reads as if it did something. */}
                    {localSendImages && (
                      <Select
                        label={t.settings.aiImagesPerRequestLabel || "Images per request"}
                        options={Array.from(
                          { length: AI_IMAGES_PER_REQUEST_MAX - AI_IMAGES_PER_REQUEST_MIN + 1 },
                          (_, i) => {
                            const n = AI_IMAGES_PER_REQUEST_MIN + i;
                            return { value: String(n), label: String(n) };
                          },
                        )}
                        value={String(localImagesPerRequest)}
                        onChange={(v) => setLocalImagesPerRequest(clampImagesPerRequest(Number(v)))}
                        helpText={t.settings.aiImagesPerRequestHelp}
                      />
                    )}
                  </BlockStack>
                </div>
          </>
        )}

        {/* Custom Tab Navigation — only visible in "content" sub-section */}
        {subSection === "content" && (
        <div style={{
          background: "#f6f6f7",
          borderRadius: "8px",
          padding: "1rem",
          borderBottom: "1px solid #e1e3e5",
        }}>
        <InlineStack gap="400">
          {tabs.map((tab, index) => {
            const isActive = selectedTab === index;
            return (
              <button
                key={tab.id}
                onClick={() => setSelectedTab(index)}
                style={{
                  textDecoration: "none",
                  padding: "1rem 0.5rem",
                  transition: "border-color 0.2s",
                  background: "none",
                  border: "none",
                  borderBottom: isActive ? "3px solid #303030" : "3px solid transparent",
                  cursor: "pointer",
                }}
              >
                <Text
                  as="span"
                  variant="bodyMd"
                  fontWeight={isActive ? "bold" : "regular"}
                  tone="base"
                >
                  {tab.content}
                </Text>
              </button>
            );
          })}
        </InlineStack>
      </div>
      )}

      {/* Tab Content */}
      <div style={{ opacity: readOnly ? 0.6 : 1, pointerEvents: readOnly ? "none" : "auto" }}>
        <BlockStack gap="400" inlineAlign="stretch">
            {/* TRANSLATIONS SUB-SECTION — mode picker + Translate Instructions block */}
            {subSection === "translations" && (
              <BlockStack gap="400">
              <div style={{ padding: "1rem", background: "#f6f6f7", borderRadius: "8px" }}>
                <BlockStack gap="400">
                  <InlineStack gap="100" blockAlign="center">
                    <Text as="h3" variant="headingMd">
                      {t.settings.translationModeLabel || 'Übersetzungsstrategie'}
                    </Text>
                  </InlineStack>
                  <Text as="p" variant="bodySm" tone="subdued">
                    {t.settings.translationModeDescription ||
                      'Steuert, wie die KI Übersetzungen an die SEO-Zeichenlimits anpasst. Die Limits selbst pflegst du unter SEO.'}
                  </Text>
                  <ChoiceList
                    title={t.settings.translationModeLabel || 'Übersetzungsstrategie'}
                    titleHidden
                    selected={[localTranslationMode]}
                    onChange={(selected) => {
                      const next = selected[0];
                      if (next === 'exact' || next === 'seo_optimized') {
                        setLocalTranslationMode(next);
                      }
                    }}
                    disabled={readOnly}
                    choices={[
                      {
                        label: t.settings.translationModeExact || 'Exakte Übersetzung (empfohlen)',
                        value: 'exact',
                        helpText:
                          t.settings.translationModeExactHelp ||
                          'Der Ausgangstext wird 1:1 übersetzt. Länge bleibt erhalten — wichtig für Rechtstexte, AGB, Widerruf.',
                      },
                      {
                        label: t.settings.translationModeSeo || 'SEO-optimierte Übersetzung',
                        value: 'seo_optimized',
                        helpText:
                          t.settings.translationModeSeoHelp ||
                          'Bei SEO-Titel, Meta-Beschreibung, Titel und Alt-Text darf die KI kürzen/umschreiben, um die SEO-Limits einzuhalten. Bodies bleiben unverändert.',
                      },
                    ]}
                  />
                  {localTranslationMode === 'seo_optimized' && (
                    <Banner tone="info">
                      <Text as="p" variant="bodySm">
                        {t.settings.translationModeSeoNote ||
                          'Aktiv nur für SEO-kritische Felder. Beschreibungen/Bodies werden weiterhin exakt übersetzt.'}
                      </Text>
                    </Banner>
                  )}
                </BlockStack>
              </div>
              {/* Keyword-aware translation. Sits between the strategy picker
                  and the free-text instructions because it is the same kind of
                  knob: it changes HOW the AI translates, not what it is told
                  about the shop. Saved with the rest of this tab. */}
              <div style={{ padding: "1rem", background: "#f6f6f7", borderRadius: "8px" }}>
                {/* A `ToggleRow` like every other decision in this card — it
                    was a hand-rolled copy of the same shape with its
                    explanation as body text, which is the third copy
                    CLAUDE.md's "Field chrome" rule exists to prevent. The
                    heading went with it: the switch's own label said the same
                    words one line lower. */}
                <ToggleRow
                  layout="inline"
                  label={t.settings.keywordAwareTranslation}
                  help={t.settings.keywordAwareTranslationHelp}
                  checked={localKeywordAware}
                  onChange={setLocalKeywordAware}
                  disabled={readOnly}
                />
              </div>
              {/* What happens to a translation when its SOURCE text changes.
                  Two switches, one card: the first decides whether the stale
                  translation is dropped at all, the second (Max) whether a
                  change is translated again right away. They sit together
                  because a merchant reasons about them together — "what does
                  the app do when the German text changes?" — and because they
                  are ALTERNATIVES: switching the re-translation on switches
                  the deletion off, here and in the policy module, since
                  deleting the rows a re-translation is about to refresh is not
                  a combination that means anything. */}
              <div style={{ padding: "1rem", background: "#f6f6f7", borderRadius: "8px" }}>
                <BlockStack gap="400">
                  <Text as="h3" variant="headingMd">
                    {t.settings.translationChangeHeading || 'Bei Änderung der Hauptsprache'}
                  </Text>

                  {/* Three `ToggleRow`s: a yes/no decision is a pill switch,
                      the switch leads (the row style the whole Settings page
                      uses) and what it MEANS lives in the ❓ — never in a
                      paragraph under the control.

                      They name a `t.help` key rather than a raw string,
                      because these explanations do not fit in a popover
                      either: the key carries a SHORT summary, the rules as
                      bullet tips, and the long version behind "Mehr erfahren".
                      Where auto-translate actually reaches, and where the
                      bulk editor's run cap hands back to the deletion, is
                      exactly that long version — it used to stand under the
                      first switch as a paragraph nobody reads.

                      What stays ON SCREEN is only what says why a switch
                      cannot be operated right now: the plan hint, and the
                      child's "the parent is off". Those are one line each. */}
                  <BlockStack gap="100">
                    <ToggleRow
                      layout="inline"
                      label={
                        t.settings.translationPurgeOnPrimaryChange ||
                        'Übersetzungen löschen, wenn der Text in der Hauptsprache geändert oder gelöscht wird'
                      }
                      helpKey="translationPurgeOnPrimaryChange"
                      checked={!autoTranslateActive && localPurgeOnChange}
                      onChange={setLocalPurgeOnChange}
                      disabled={readOnly || autoTranslateActive}
                    />
                    {/* ONE line, like the two below it: the switch is greyed
                        and a stored `true` renders unchecked, so without this
                        the row says nothing about why. The enumeration that
                        used to stand here — where the re-translation actually
                        reaches, and where the bulk editor's run cap hands back
                        to the deletion — is the ❓'s `details` now. A reason,
                        not an explanation. */}
                    {autoTranslateActive && (
                      <Text as="p" variant="bodySm" tone="subdued">
                        {t.settings.translationPurgeSupersededNote ||
                          'Nicht nötig, solange automatisch neu übersetzt wird.'}
                      </Text>
                    )}
                  </BlockStack>

                  <BlockStack gap="100">
                    <ToggleRow
                      layout="inline"
                      label={
                        t.settings.autoTranslateExternalChanges ||
                        'Texte automatisch neu übersetzen, wenn sich der Originaltext ändert'
                      }
                      helpKey="autoTranslateExternalChanges"
                      checked={autoTranslateActive}
                      onChange={setLocalAutoTranslateExternal}
                      disabled={readOnly || !canAutoTranslateExternal}
                    />
                    {!canAutoTranslateExternal && (
                      <Text as="p" variant="bodySm" tone="subdued">
                        {(t.settings.autoTranslateExternalChangesPlanHint ||
                          'Ab dem {plan}-Plan verfügbar.').replace(
                          '{plan}',
                          PLAN_DISPLAY_NAMES[AUTO_TRANSLATE_MIN_PLAN],
                        )}
                      </Text>
                    )}
                    {/* The sub-decision, INDENTED under the switch it belongs
                        to: a handle is a URL, so "translate the texts" must not
                        silently move the shop's addresses as well. Off by
                        default, disabled while the parent is off — and the
                        stored value is kept either way, so trying the parent
                        switch does not discard this answer. */}
                    <div style={{ paddingInlineStart: "2.25rem" }}>
                      <ToggleRow
                        layout="inline"
                        label={t.settings.autoTranslateHandles || 'Auch URL-Handles übersetzen'}
                        helpKey="autoTranslateHandles"
                        checked={autoTranslateActive && localAutoTranslateHandles}
                        onChange={setLocalAutoTranslateHandles}
                        disabled={readOnly || !canAutoTranslateExternal || !autoTranslateActive}
                      />
                      {canAutoTranslateExternal && !autoTranslateActive && (
                        <Text as="p" variant="bodySm" tone="subdued">
                          {t.settings.autoTranslateHandlesRequiresParent ||
                            'Nur möglich, wenn automatisch neu übersetzt wird.'}
                        </Text>
                      )}
                    </div>
                    {/* The OPTIONAL daily limit, directly under the handle
                        switch and indented the same way: a sub-decision of
                        the auto-translation. Empty = no limit. What it limits,
                        and what happens to refused work (the retry list), is
                        the ❓'s business. */}
                    <div style={{ paddingInlineStart: "2.25rem", maxWidth: "28rem" }}>
                      <TextField
                        label={
                          <FieldLabel
                            label={t.settings.autoTranslateDailyLimit || 'Höchstens so viele Einträge pro Tag erstmals übersetzen'}
                            helpKey="autoTranslateDailyLimit"
                          />
                        }
                        type="number"
                        min={1}
                        autoComplete="off"
                        value={autoTranslateActive ? localDailyLimit : storedDailyLimit}
                        onChange={setLocalDailyLimit}
                        placeholder={t.settings.autoTranslateDailyLimitPlaceholder || 'Keine Grenze'}
                        disabled={readOnly || !canAutoTranslateExternal || !autoTranslateActive}
                        error={
                          autoTranslateActive && dailyLimitInvalid
                            ? t.settings.autoTranslateDailyLimitInvalid || 'Eine ganze Zahl ab 1 — oder leer für keine Grenze.'
                            : undefined
                        }
                      />
                      {autoTranslateRetrySummary &&
                        (autoTranslateRetrySummary.pending > 0 || autoTranslateRetrySummary.exhausted > 0) && (
                          <BlockStack gap="100">
                            <Text as="p" variant="bodySm" tone="subdued">
                              {(t.settings.autoTranslateRetrySummary ||
                                'Wiederholungsliste: {pending} wartend, {exhausted} endgültig fehlgeschlagen.')
                                .replace('{pending}', String(autoTranslateRetrySummary.pending))
                                .replace('{exhausted}', String(autoTranslateRetrySummary.exhausted))}
                            </Text>
                            {autoTranslateRetrySummary.exhaustedItems.map((item) => (
                              <Text key={item.resourceId} as="p" variant="bodySm" tone="critical">
                                {item.resourceTitle || item.resourceId}
                                {item.resourceType === 'MediaImage' || item.resourceId.endsWith('#featuredAlt')
                                  ? ` ${t.settings.autoTranslateRetryAltSuffix || '(alt text)'}`
                                  : ''}
                                {item.lastError
                                  ? ` — ${
                                      // A managed-AI refusal carries its reason (`managed_ai_refused:<reason>`),
                                      // rendered by the same function the Tasks tab uses.
                                      (item.lastError.startsWith('managed_ai_refused:')
                                        ? taskErrorText(item.lastError, t)
                                        : null) ||
                                      (t.settings.autoTranslateRetryErrors as Record<string, string> | undefined)?.[item.lastError] ||
                                      t.settings.autoTranslateRetryErrors?.run_failed ||
                                      'Übersetzung fehlgeschlagen'
                                    }`
                                  : ''}
                              </Text>
                            ))}
                          </BlockStack>
                        )}
                    </div>
                  </BlockStack>
                </BlockStack>
              </div>
              <div style={{ padding: "1rem", background: "#f6f6f7", borderRadius: "8px" }}>
                <BlockStack gap="400">
                  <InlineStack gap="100" blockAlign="center">
                    <Text as="h3" variant="headingMd">
                      {t.settings.translateInstructionsLabel || 'Translate Instructions'}
                    </Text>
                    <HelpTooltip helpKey="translateInstructions" />
                  </InlineStack>
                  <div>
                    <InlineStack align="space-between" blockAlign="center">
                      <Text as="p" variant="bodyMd" fontWeight="medium">
                        {t.settings.instructionsLabel || 'Instructions'}
                      </Text>
                      <Button
                        size="slim"
                        onClick={() => handleFieldChange('translateInstructions', DEFAULT_GENERAL_INSTRUCTIONS.translateInstructions)}
                        tone="critical"
                        variant="plain"
                      >
                        {t.settings?.resetField || "Reset"}
                      </Button>
                    </InlineStack>
                    <TextField
                      label=""
                      value={localInstructions.translateInstructions || ''}
                      onChange={(v) => handleFieldChange('translateInstructions', v)}
                      multiline={8}
                      placeholder={t.settings.translateInstructionsPlaceholder || 'Instructions for the Translate function...'}
                      helpText={`${(localInstructions.translateInstructions || '').length} ${t.products.characters}`}
                      autoComplete="off"
                    />
                  </div>
                </BlockStack>
              </div>
              </BlockStack>
            )}

            {/* CONTENT GENERATION SUB-SECTION — original entity tabs */}
            {subSection === "content" && selectedTab === 0 && (
              <>
                <Text as="p" variant="bodyMd" tone="subdued">
                  {t.settings.generalTabDescription || 'These instructions control how the "Format" function behaves. The Format function preserves your original text and only applies formatting changes.'}
                </Text>


                {/* Writing Style Instructions */}
                <div style={{ padding: "1rem", background: "#f6f6f7", borderRadius: "8px" }}>
                  <BlockStack gap="400">
                    <InlineStack gap="100" blockAlign="center">
                      <Text as="h3" variant="headingMd">
                        {t.settings.writingStyleInstructionsLabel || 'Writing Style'}
                      </Text>
                      <HelpTooltip helpKey="writingStyleInstructions" />
                    </InlineStack>
                    <div>
                      <InlineStack align="space-between" blockAlign="center">
                        <Text as="p" variant="bodyMd" fontWeight="medium">
                          {t.settings.instructionsLabel || 'Instructions'}
                        </Text>
                        <Button
                          size="slim"
                          onClick={() => handleFieldChange('writingStyleInstructions', DEFAULT_GENERAL_INSTRUCTIONS.writingStyleInstructions)}
                          tone="critical"
                          variant="plain"
                        >
                          {t.settings?.resetField || "Reset"}
                        </Button>
                      </InlineStack>
                      <TextField
                        label=""
                        value={localInstructions.writingStyleInstructions || ''}
                        onChange={(v) => handleFieldChange('writingStyleInstructions', v)}
                        multiline={8}
                        placeholder={t.settings.writingStyleInstructionsPlaceholder || 'Instructions for writing style...'}
                        helpText={`${(localInstructions.writingStyleInstructions || '').length} ${t.products.characters}`}
                        autoComplete="off"
                      />
                    </div>
                  </BlockStack>
                </div>

                {/* Format Instructions */}
                <div style={{ padding: "1rem", background: "#f6f6f7", borderRadius: "8px" }}>
                  <BlockStack gap="400">
                    <InlineStack gap="100" blockAlign="center">
                      <Text as="h3" variant="headingMd">
                        {t.settings.formatPreserveInstructionsLabel || 'Format Instructions'}
                      </Text>
                      <HelpTooltip helpKey="formatInstructions" />
                    </InlineStack>
                    <div>
                      <InlineStack align="space-between" blockAlign="center">
                        <Text as="p" variant="bodyMd" fontWeight="medium">
                          {t.settings.instructionsLabel || 'Instructions'}
                        </Text>
                        <Button
                          size="slim"
                          onClick={() => handleFieldChange('formatPreserveInstructions', DEFAULT_GENERAL_INSTRUCTIONS.formatPreserveInstructions)}
                          tone="critical"
                          variant="plain"
                        >
                          {t.settings?.resetField || "Reset"}
                        </Button>
                      </InlineStack>
                      <TextField
                        label=""
                        value={localInstructions.formatPreserveInstructions || ''}
                        onChange={(v) => handleFieldChange('formatPreserveInstructions', v)}
                        multiline={8}
                        placeholder={t.settings.formatPreserveInstructionsPlaceholder || 'Instructions for the Format function...'}
                        helpText={`${(localInstructions.formatPreserveInstructions || '').length} ${t.products.characters}`}
                        autoComplete="off"
                      />
                    </div>
                  </BlockStack>
                </div>
              </>
            )}

            {/* PRODUCTS TAB */}
            {subSection === "content" && selectedTab === 1 && (
              <>
                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldAltText}
                  formatValue={localInstructions.productAltTextFormat}
                  instructionsValue={localInstructions.productAltTextInstructions}
                  onFormatChange={(v) => handleFieldChange('productAltTextFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('productAltTextInstructions', v)}
                  onResetFormat={() => handleResetFormatField('productAltTextFormat', 'products')}
                  onResetInstructions={() => handleResetInstructionsField('productAltTextInstructions', 'products')}
                  formatPlaceholder={t.settings.productAltTextFormatPlaceholder}
                  instructionsPlaceholder={t.settings.productAltTextInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldTitle}
                  formatValue={localInstructions.productTitleFormat}
                  instructionsValue={localInstructions.productTitleInstructions}
                  onFormatChange={(v) => handleFieldChange('productTitleFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('productTitleInstructions', v)}
                  onResetFormat={() => handleResetFormatField('productTitleFormat', 'products')}
                  onResetInstructions={() => handleResetInstructionsField('productTitleInstructions', 'products')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.productTitleFormatPlaceholder}
                  instructionsPlaceholder={t.settings.productTitleInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldDescription}
                  formatValue={localInstructions.productDescriptionFormat}
                  instructionsValue={localInstructions.productDescriptionInstructions}
                  onFormatChange={(v) => handleFieldChange('productDescriptionFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('productDescriptionInstructions', v)}
                  onResetFormat={() => handleResetFormatField('productDescriptionFormat', 'products')}
                  onResetInstructions={() => handleResetInstructionsField('productDescriptionInstructions', 'products')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.productDescriptionFormatPlaceholder}
                  instructionsPlaceholder={t.settings.productDescriptionInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                  isHtmlField={true}
                  htmlMode={htmlModes['productDescriptionFormat'] || 'rendered'}
                  onToggleHtmlMode={() => handleToggleHtmlMode('productDescriptionFormat')}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldUrlHandle}
                  formatValue={localInstructions.productHandleFormat}
                  instructionsValue={localInstructions.productHandleInstructions}
                  onFormatChange={(v) => handleFieldChange('productHandleFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('productHandleInstructions', v)}
                  onResetFormat={() => handleResetFormatField('productHandleFormat', 'products')}
                  onResetInstructions={() => handleResetInstructionsField('productHandleInstructions', 'products')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.productHandleFormatPlaceholder}
                  instructionsPlaceholder={t.settings.productHandleInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldSeoTitle}
                  formatValue={localInstructions.productSeoTitleFormat}
                  instructionsValue={localInstructions.productSeoTitleInstructions}
                  onFormatChange={(v) => handleFieldChange('productSeoTitleFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('productSeoTitleInstructions', v)}
                  onResetFormat={() => handleResetFormatField('productSeoTitleFormat', 'products')}
                  onResetInstructions={() => handleResetInstructionsField('productSeoTitleInstructions', 'products')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.productSeoTitleFormatPlaceholder}
                  instructionsPlaceholder={t.settings.productSeoTitleInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldMetaDescription}
                  formatValue={localInstructions.productMetaDescFormat}
                  instructionsValue={localInstructions.productMetaDescInstructions}
                  onFormatChange={(v) => handleFieldChange('productMetaDescFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('productMetaDescInstructions', v)}
                  onResetFormat={() => handleResetFormatField('productMetaDescFormat', 'products')}
                  onResetInstructions={() => handleResetInstructionsField('productMetaDescInstructions', 'products')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.productMetaDescFormatPlaceholder}
                  instructionsPlaceholder={t.settings.productMetaDescInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />
              </>
            )}

            {/* COLLECTIONS TAB */}
            {subSection === "content" && selectedTab === 2 && (
              <>
                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldTitle}
                  formatValue={localInstructions.collectionTitleFormat}
                  instructionsValue={localInstructions.collectionTitleInstructions}
                  onFormatChange={(v) => handleFieldChange('collectionTitleFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('collectionTitleInstructions', v)}
                  onResetFormat={() => handleResetFormatField('collectionTitleFormat', 'collections')}
                  onResetInstructions={() => handleResetInstructionsField('collectionTitleInstructions', 'collections')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.collectionTitleFormatPlaceholder}
                  instructionsPlaceholder={t.settings.collectionTitleInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldDescription}
                  formatValue={localInstructions.collectionDescriptionFormat}
                  instructionsValue={localInstructions.collectionDescriptionInstructions}
                  onFormatChange={(v) => handleFieldChange('collectionDescriptionFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('collectionDescriptionInstructions', v)}
                  onResetFormat={() => handleResetFormatField('collectionDescriptionFormat', 'collections')}
                  onResetInstructions={() => handleResetInstructionsField('collectionDescriptionInstructions', 'collections')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.collectionDescriptionFormatPlaceholder}
                  instructionsPlaceholder={t.settings.collectionDescriptionInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                  isHtmlField={true}
                  htmlMode={htmlModes['collectionDescriptionFormat'] || 'rendered'}
                  onToggleHtmlMode={() => handleToggleHtmlMode('collectionDescriptionFormat')}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldUrlHandle}
                  formatValue={localInstructions.collectionHandleFormat}
                  instructionsValue={localInstructions.collectionHandleInstructions}
                  onFormatChange={(v) => handleFieldChange('collectionHandleFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('collectionHandleInstructions', v)}
                  onResetFormat={() => handleResetFormatField('collectionHandleFormat', 'collections')}
                  onResetInstructions={() => handleResetInstructionsField('collectionHandleInstructions', 'collections')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.collectionHandleFormatPlaceholder}
                  instructionsPlaceholder={t.settings.collectionHandleInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldSeoTitle}
                  formatValue={localInstructions.collectionSeoTitleFormat}
                  instructionsValue={localInstructions.collectionSeoTitleInstructions}
                  onFormatChange={(v) => handleFieldChange('collectionSeoTitleFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('collectionSeoTitleInstructions', v)}
                  onResetFormat={() => handleResetFormatField('collectionSeoTitleFormat', 'collections')}
                  onResetInstructions={() => handleResetInstructionsField('collectionSeoTitleInstructions', 'collections')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.collectionSeoTitleFormatPlaceholder}
                  instructionsPlaceholder={t.settings.collectionSeoTitleInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldMetaDescription}
                  formatValue={localInstructions.collectionMetaDescFormat}
                  instructionsValue={localInstructions.collectionMetaDescInstructions}
                  onFormatChange={(v) => handleFieldChange('collectionMetaDescFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('collectionMetaDescInstructions', v)}
                  onResetFormat={() => handleResetFormatField('collectionMetaDescFormat', 'collections')}
                  onResetInstructions={() => handleResetInstructionsField('collectionMetaDescInstructions', 'collections')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.collectionMetaDescFormatPlaceholder}
                  instructionsPlaceholder={t.settings.collectionMetaDescInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />
              </>
            )}

            {/* BLOGS TAB */}
            {subSection === "content" && selectedTab === 3 && (
              <>
                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldTitle}
                  formatValue={localInstructions.blogTitleFormat}
                  instructionsValue={localInstructions.blogTitleInstructions}
                  onFormatChange={(v) => handleFieldChange('blogTitleFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('blogTitleInstructions', v)}
                  onResetFormat={() => handleResetFormatField('blogTitleFormat', 'blogs')}
                  onResetInstructions={() => handleResetInstructionsField('blogTitleInstructions', 'blogs')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.blogTitleFormatPlaceholder}
                  instructionsPlaceholder={t.settings.blogTitleInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldContent}
                  formatValue={localInstructions.blogDescriptionFormat}
                  instructionsValue={localInstructions.blogDescriptionInstructions}
                  onFormatChange={(v) => handleFieldChange('blogDescriptionFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('blogDescriptionInstructions', v)}
                  onResetFormat={() => handleResetFormatField('blogDescriptionFormat', 'blogs')}
                  onResetInstructions={() => handleResetInstructionsField('blogDescriptionInstructions', 'blogs')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.blogDescriptionFormatPlaceholder}
                  instructionsPlaceholder={t.settings.blogDescriptionInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                  isHtmlField={true}
                  htmlMode={htmlModes['blogDescriptionFormat'] || 'rendered'}
                  onToggleHtmlMode={() => handleToggleHtmlMode('blogDescriptionFormat')}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldUrlHandle}
                  formatValue={localInstructions.blogHandleFormat}
                  instructionsValue={localInstructions.blogHandleInstructions}
                  onFormatChange={(v) => handleFieldChange('blogHandleFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('blogHandleInstructions', v)}
                  onResetFormat={() => handleResetFormatField('blogHandleFormat', 'blogs')}
                  onResetInstructions={() => handleResetInstructionsField('blogHandleInstructions', 'blogs')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.blogHandleFormatPlaceholder}
                  instructionsPlaceholder={t.settings.blogHandleInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldSeoTitle}
                  formatValue={localInstructions.blogSeoTitleFormat}
                  instructionsValue={localInstructions.blogSeoTitleInstructions}
                  onFormatChange={(v) => handleFieldChange('blogSeoTitleFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('blogSeoTitleInstructions', v)}
                  onResetFormat={() => handleResetFormatField('blogSeoTitleFormat', 'blogs')}
                  onResetInstructions={() => handleResetInstructionsField('blogSeoTitleInstructions', 'blogs')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.blogSeoTitleFormatPlaceholder}
                  instructionsPlaceholder={t.settings.blogSeoTitleInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldMetaDescription}
                  formatValue={localInstructions.blogMetaDescFormat}
                  instructionsValue={localInstructions.blogMetaDescInstructions}
                  onFormatChange={(v) => handleFieldChange('blogMetaDescFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('blogMetaDescInstructions', v)}
                  onResetFormat={() => handleResetFormatField('blogMetaDescFormat', 'blogs')}
                  onResetInstructions={() => handleResetInstructionsField('blogMetaDescInstructions', 'blogs')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.blogMetaDescFormatPlaceholder}
                  instructionsPlaceholder={t.settings.blogMetaDescInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />
              </>
            )}

            {/* PAGES TAB */}
            {subSection === "content" && selectedTab === 4 && (
              <>
                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldTitle}
                  formatValue={localInstructions.pageTitleFormat}
                  instructionsValue={localInstructions.pageTitleInstructions}
                  onFormatChange={(v) => handleFieldChange('pageTitleFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('pageTitleInstructions', v)}
                  onResetFormat={() => handleResetFormatField('pageTitleFormat', 'pages')}
                  onResetInstructions={() => handleResetInstructionsField('pageTitleInstructions', 'pages')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.pageTitleFormatPlaceholder}
                  instructionsPlaceholder={t.settings.pageTitleInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldContent}
                  formatValue={localInstructions.pageDescriptionFormat}
                  instructionsValue={localInstructions.pageDescriptionInstructions}
                  onFormatChange={(v) => handleFieldChange('pageDescriptionFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('pageDescriptionInstructions', v)}
                  onResetFormat={() => handleResetFormatField('pageDescriptionFormat', 'pages')}
                  onResetInstructions={() => handleResetInstructionsField('pageDescriptionInstructions', 'pages')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.pageDescriptionFormatPlaceholder}
                  instructionsPlaceholder={t.settings.pageDescriptionInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                  isHtmlField={true}
                  htmlMode={htmlModes['pageDescriptionFormat'] || 'rendered'}
                  onToggleHtmlMode={() => handleToggleHtmlMode('pageDescriptionFormat')}
                />

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldUrlHandle}
                  formatValue={localInstructions.pageHandleFormat}
                  instructionsValue={localInstructions.pageHandleInstructions}
                  onFormatChange={(v) => handleFieldChange('pageHandleFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('pageHandleInstructions', v)}
                  onResetFormat={() => handleResetFormatField('pageHandleFormat', 'pages')}
                  onResetInstructions={() => handleResetInstructionsField('pageHandleInstructions', 'pages')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.pageHandleFormatPlaceholder}
                  instructionsPlaceholder={t.settings.pageHandleInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                />
              </>
            )}

            {/* POLICIES TAB */}
            {subSection === "content" && selectedTab === 5 && (
              <>
                <Text as="p" variant="bodyMd" tone="subdued">
                  {t.settings.policyNotice}
                </Text>

                <AIInstructionFieldGroup
                  fieldName={t.settings.fieldContent}
                  formatValue={localInstructions.policyDescriptionFormat}
                  instructionsValue={localInstructions.policyDescriptionInstructions}
                  onFormatChange={(v) => handleFieldChange('policyDescriptionFormat', v)}
                  onInstructionsChange={(v) => handleFieldChange('policyDescriptionInstructions', v)}
                  onResetFormat={() => handleResetFormatField('policyDescriptionFormat', 'policies')}
                  onResetInstructions={() => handleResetInstructionsField('policyDescriptionInstructions', 'policies')}
                  resetFormatText={t.settings?.resetField || "Reset"}
                  resetInstructionsText={t.settings?.resetField || "Reset"}
                  formatPlaceholder={t.settings.policyDescriptionFormatPlaceholder}
                  instructionsPlaceholder={t.settings.policyDescriptionInstructionsPlaceholder}
                  formatLabel={t.settings.formatLabel}
                  instructionsLabel={t.settings.instructionsLabel}
                  isHtmlField={true}
                  htmlMode={htmlModes['policyDescriptionFormat'] || 'rendered'}
                  onToggleHtmlMode={() => handleToggleHtmlMode('policyDescriptionFormat')}
                />
              </>
            )}
        </BlockStack>
      </div>

      {/* Reset All Button — only meaningful for the entity-tab strip. */}
      {!readOnly && subSection === "content" && (
        <div style={{ paddingTop: "1rem", borderTop: "1px solid #e1e3e5" }}>
          <InlineStack align="start">
            <Button onClick={handleResetAll} tone="critical">
              {t.settings?.resetAllFields || "Alle Felder zurücksetzen"}
            </Button>
          </InlineStack>
        </div>
      )}
    </BlockStack>
    </Card>

    {/* Glossary sits in the "translations" sub-section, below the AI instructions
        card. It has its own save (via useFetcher inside the component) — separate
        from the AI instructions save button above. */}
    {subSection === "translations" && (
      <SettingsGlossaryTab
        entries={glossaryEntries}
        shopLocales={shopLocales}
        primaryShopLocale={primaryShopLocale}
        t={t}
        onHasChangesChange={onGlossaryHasChangesChange}
      />
    )}
    </BlockStack>
  );
}
