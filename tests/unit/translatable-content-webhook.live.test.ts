/**
 * @vitest-environment node
 *
 * The webhook topics that would close the "someone edited it outside this app"
 * gaps, checked against Shopify's REAL schema of the pinned API version.
 *
 * Opt-in (`SHOPIFY_SCHEMA_CHECK=1 npm run test`), same convention and same
 * endpoint as collection-sources-schema.live.test.ts: the ordinary suite must
 * not depend on the network.
 *
 * WHY THIS EXISTS. Shopify has a `translatable_content/update` webhook (fires
 * when the SOURCE text of any translatable resource changes — alt texts of
 * collection/article images, menus, theme content, metaobjects included) but,
 * as last measured (2026-11-29, report AUTO_TRANSLATION_GAPS §2), only in
 * `unstable`. We do NOT subscribe to it while it is unstable. This test is the
 * tripwire: it FAILS the day the topic (or a file/media topic, which would
 * cover image alt texts as well) shows up in a version this app talks to, so
 * the owner decides on a subscription — which needs a TOML change and with it
 * a re-consent round — instead of finding out by accident.
 *
 * Versions checked: the one the process resolves (`SHOPIFY_API_VERSION`, else
 * the default) AND the `api_version` of both TOMLs, because webhooks are
 * subscribed under the TOML's version while the Admin API calls use the env
 * var's, and the two have differed.
 *
 * NOT measured from the build sandbox: its egress proxy answers 403 for the
 * schema proxy (2026-11-29), so a run there reports "could not reach", never
 * "topic absent" — an unreachable schema is not a negative answer.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildClientSchema, getIntrospectionQuery, type IntrospectionQuery } from "graphql";
import { resolveApiVersionString } from "../../app/utils/api-version";

const enabled = process.env.SHOPIFY_SCHEMA_CHECK === "1";

/** Topics that would make a separate sweep for these surfaces unnecessary. */
const WATCHED_TOPIC = /^(TRANSLATABLE_CONTENT(_|$)|FILES?_|MEDIA_)/;

function tomlVersions(): string[] {
  const versions: string[] = [];
  for (const file of ["shopify.app.dev.toml", "shopify.app.prod.toml"]) {
    try {
      const text = readFileSync(resolve(__dirname, "../..", file), "utf8");
      const match = text.match(/^\s*api_version\s*=\s*"([^"]+)"/m);
      if (match) versions.push(match[1]);
    } catch {
      // A missing TOML is simply not a version to check.
    }
  }
  return versions;
}

const versions = [...new Set([resolveApiVersionString(), ...tomlVersions()])].filter((v) => v !== "unstable");

describe.skipIf(!enabled)("webhook topics that would replace the drift sweep (live schema)", () => {
  const topicsByVersion = new Map<string, string[] | { unreachable: string }>();

  beforeAll(async () => {
    for (const version of versions) {
      const endpoint = `https://shopify.dev/admin-graphql-direct-proxy/${version}`;
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: getIntrospectionQuery({ descriptions: false }) }),
        });
        if (!response.ok) {
          // MEASURED 2026-11-30 (CP_MESSBERICHT_2026-11-30.md, A4): the proxy answers HTTP 400
          // {"error":"Invalid API version"} for a version Shopify no longer serves (2025-10 after
          // 2026-10-01). That is a pinned VERSION that expired, not a missing topic.
          const hint =
            response.status === 400
              ? " (probably 'Invalid API version': the version is no longer supported by Shopify - it comes from SHOPIFY_API_VERSION in the local .env or from api_version in a shopify.app.*.toml; set it to a supported one such as 2026-07)"
              : "";
          topicsByVersion.set(version, { unreachable: `HTTP ${response.status}${hint}` });
          continue;
        }
        const body = (await response.json()) as { data?: IntrospectionQuery };
        if (!body.data) {
          topicsByVersion.set(version, { unreachable: "no introspection data" });
          continue;
        }
        const schema = buildClientSchema(body.data);
        const topic = schema.getType("WebhookSubscriptionTopic") as { getValues?: () => Array<{ name: string }> } | undefined;
        if (!topic?.getValues) {
          topicsByVersion.set(version, { unreachable: "WebhookSubscriptionTopic missing in the schema" });
          continue;
        }
        topicsByVersion.set(version, topic.getValues().map((value) => value.name));
      } catch (error) {
        topicsByVersion.set(version, { unreachable: error instanceof Error ? error.message : String(error) });
      }
    }
  }, 180000);

  it("could reach the schema of every pinned version (an unreachable schema is NOT a negative answer)", () => {
    const unreachable = [...topicsByVersion].filter(([, topics]) => !Array.isArray(topics));
    expect(
      unreachable.map(([version, topics]) => `${version}: ${(topics as { unreachable: string }).unreachable}`),
      "The schema proxy could not be read — do NOT take that as 'the topic does not exist'. Re-run where shopify.dev is reachable.",
    ).toEqual([]);
  });

  it("no translatable-content, file or media webhook topic exists in a pinned version yet", () => {
    // Nothing read = nothing established: never a vacuous pass.
    expect([...topicsByVersion.values()].some((topics) => Array.isArray(topics)), "no schema could be read").toBe(true);
    const found: string[] = [];
    for (const [version, topics] of topicsByVersion) {
      if (!Array.isArray(topics)) continue;
      for (const topic of topics) if (WATCHED_TOPIC.test(topic)) found.push(`${version}: ${topic}`);
    }
    expect(
      found,
      "A webhook that reports changed source text (or file/media changes) is now available in a pinned API version. " +
        "Decide whether to subscribe: it would replace the drift sweep for alt texts, menus, theme content and metaobjects, " +
        "but it needs a TOML change (a new subscription) and with it one re-consent round — see CLAUDE.md, " +
        "'A webhook-less type is repaired by its own SAVE' and the featured-alt invariant.",
    ).toEqual([]);
  });
});
