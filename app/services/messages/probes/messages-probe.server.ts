/**
 * Dispatcher for Settings → Probes → Messages (`kind=messages` on
 * api.translation-probe.tsx). Dev build only; each probe is loaded on demand.
 */
import { data as json } from "react-router";

export interface MessagesProbeArgs {
  admin: { graphql: unknown };
  session: { shop: string };
  formData: FormData;
}

export async function runMessagesProbeRoute(args: MessagesProbeArgs) {
  if (process.env.APP_ENV !== "development") {
    return json({ error: "Not available." }, { status: 403 });
  }
  switch (String(args.formData.get("probe") ?? "")) {
    case "mailbox": {
      const { runMailboxProbeRoute } = await import("./mailbox-probe.server");
      return runMailboxProbeRoute(args);
    }
    case "quality": {
      const { runQualityProbe } = await import("./quality-probe.server");
      return runQualityProbe(args);
    }
    case "facts": {
      const { runFactsProbe } = await import("./facts-probe.server");
      return runFactsProbe(args);
    }
    case "proxy": {
      const { runProxyTimingProbe } = await import("./proxy-timing-probe.server");
      return runProxyTimingProbe(args);
    }
    default:
      return json({ error: "Unknown probe." }, { status: 400 });
  }
}
