import { BlockStack, InlineStack, Text, Button } from "@shopify/polaris";
import { DisabledActionTooltip } from "./DisabledActionTooltip";
import { useI18n } from "../contexts/I18nContext";
import { useSingleLocaleHint } from "../contexts/LocaleAvailabilityContext";
import { sanitizeHTML } from "../utils/sanitizer";
import { useMemo } from "react";
import { stripTags } from "../utils/text-bounds.js";

interface AISuggestionBannerProps {
  fieldType: string;
  suggestionText: string;
  isHtml?: boolean;
  onAccept: () => void;
  onDecline: () => void;
  onAcceptAndTranslate?: () => void;
  acceptLabel: string;
  declineLabel: string;
  acceptAndTranslateLabel?: string;
  titleLabel: string;
  /**
   * For callers outside the editor's `LocaleAvailabilityProvider` (the image
   * manager derives the same hint from its own props): overrides the context's.
   */
  singleLocaleHint?: string;
  /** Greys every button out (a request that would collide with the answer is running). */
  disabled?: boolean;
}

export function AISuggestionBanner({
  fieldType,
  suggestionText,
  isHtml = false,
  onAccept,
  onDecline,
  onAcceptAndTranslate,
  acceptLabel,
  declineLabel,
  acceptAndTranslateLabel,
  titleLabel,
  singleLocaleHint: singleLocaleHintProp,
  disabled = false,
}: AISuggestionBannerProps) {
  const { t } = useI18n();
  // "Accept & Translate" degrades to a plain "Accept" in a single-language shop,
  // so it is greyed out rather than silently doing half of what it promises.
  const contextSingleLocaleHint = useSingleLocaleHint();
  const singleLocaleHint = singleLocaleHintProp ?? contextSingleLocaleHint;

  // Sanitize HTML content to prevent XSS attacks
  const sanitizedHTML = useMemo(() =>
    isHtml ? sanitizeHTML(suggestionText) : suggestionText,
    [isHtml, suggestionText]
  );

  // Calculate character count (strip HTML tags for accurate count) - memoized for performance
  const charCount = useMemo(() =>
    isHtml
      ? stripTags(suggestionText, "").length
      : suggestionText.length,
    [isHtml, suggestionText]
  );

  return (
    <div
      style={{
        marginTop: "0.5rem",
        padding: "1rem",
        background: "#f0f9ff",
        border: "1px solid #0891b2",
        borderRadius: "8px"
      }}
    >
      <BlockStack gap="300">
        <Text as="p" variant="bodyMd" fontWeight="semibold">
          {titleLabel}
        </Text>
        {isHtml ? (
          <div className="ai-suggestion-html-content" dangerouslySetInnerHTML={{ __html: sanitizedHTML }} />
        ) : (
          <Text as="p" variant="bodyMd">
            {suggestionText}
          </Text>
        )}
        <InlineStack gap="200" align="space-between" blockAlign="center">
          <InlineStack gap="200">
            <Button size="slim" variant="primary" onClick={onAccept} disabled={disabled}>
              {acceptLabel}
            </Button>
            {onAcceptAndTranslate && acceptAndTranslateLabel && (
              <DisabledActionTooltip hint={singleLocaleHint}>
                <Button size="slim" onClick={onAcceptAndTranslate} disabled={!!singleLocaleHint || disabled}>
                  {acceptAndTranslateLabel}
                </Button>
              </DisabledActionTooltip>
            )}
            <Button size="slim" onClick={onDecline}>
              {declineLabel}
            </Button>
          </InlineStack>
          <Text as="p" variant="bodySm" tone="subdued">
            {charCount} {t.products.characters}
          </Text>
        </InlineStack>
      </BlockStack>
    </div>
  );
}
