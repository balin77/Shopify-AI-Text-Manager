/**
 * Settings → Probes → Messages: the diagnostics for the message center
 * (PLAN_MESSAGE_CENTER §12). Dev build only; all of them go through
 * api.translation-probe.tsx with `kind=messages`.
 */
import { BlockStack } from "@shopify/polaris";
import { MailboxProbeCard } from "./MailboxProbeCard";
import { QualityProbeCard } from "./QualityProbeCard";
import { FactsProbeCard } from "./FactsProbeCard";
import { ProxyTimingProbeCard } from "./ProxyTimingProbeCard";

export function SettingsMessagesProbeTab() {
  return (
    <BlockStack gap="500">
      <MailboxProbeCard />
      <QualityProbeCard />
      <FactsProbeCard />
      <ProxyTimingProbeCard />
    </BlockStack>
  );
}
