/**
 * SSRF guard for a mail host a MERCHANT typed, plus the port allowlist.
 *
 * Two steps, and both are needed: `normalizeMailHost` looks at the NAME,
 * `resolvePublicMailHost` at what it RESOLVES to. The caller then connects to
 * the returned address (not to the name again), or a second lookup could answer
 * with an internal address (DNS rebinding).
 *
 * Server-only. Imports nothing from the Admin API, the database or AI, so the
 * later inbox can reuse it as is.
 */
import { Resolver } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { domainToASCII } from "node:url";
import { isPrivateOrLoopbackHost } from "../../utils/private-host";

export type MailHostRejection =
  | "empty"
  | "notAHostname"
  | "ipLiteral"
  | "singleLabel"
  | "tooLong"
  | "reservedSuffix";

export type NormalizedMailHost = { ok: true; host: string } | { ok: false; reason: MailHostRejection };

/** Names that only ever mean something inside somebody's own network. */
const RESERVED_SUFFIXES = ["internal", "local", "localhost", "localdomain", "lan", "home.arpa"];

const no = (reason: MailHostRejection): NormalizedMailHost => ({ ok: false, reason });

export function normalizeMailHost(input: unknown): NormalizedMailHost {
  if (typeof input !== "string") return no("empty");
  let text = input.trim().toLowerCase();
  if (!text) return no("empty");
  // Before any URL-ish parsing: scheme, path, port, userinfo, query, percent
  // escapes, spaces and control characters are all refused outright.
  if (/[\s\u0000-\u001f\u007f]/.test(text)) return no("notAHostname");
  if (/[[\]]/.test(text) || (text.match(/:/g)?.length ?? 0) > 1) return no("ipLiteral");
  if (/[/\\?#@:%]/.test(text)) return no("notAHostname");
  if (text.endsWith(".")) text = text.slice(0, -1);
  if (!text) return no("empty");

  // domainToASCII runs the URL host parser, which also rewrites IPv4 spellings
  // ("127.1" -> "127.0.0.1"), so the IP rule below runs on its OUTPUT.
  const ascii = domainToASCII(text).toLowerCase();
  if (!ascii) return no("notAHostname");
  if (isIP(ascii) || isIP(text)) return no("ipLiteral");
  const labels = ascii.split(".");
  // WHATWG rule: a name whose last label is a number (decimal or hex) is an
  // IPv4 address in one of its many spellings (2130706433, 0x7f.1, 0177.0.0.1).
  if (/^(0x[0-9a-f]*|[0-9]+)$/.test(labels[labels.length - 1])) return no("ipLiteral");
  if (ascii.length > 253) return no("tooLong");
  if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return no("notAHostname");
  // Suffixes first: "localhost" is both single-label and reserved.
  if (RESERVED_SUFFIXES.some((s) => ascii === s || ascii.endsWith(`.${s}`))) return no("reservedSuffix");
  if (labels.length < 2) return no("singleLabel");
  return { ok: true, host: ascii };
}

/**
 * Ranges that are not publicly routable and that `isPrivateOrLoopbackHost` does
 * not cover. Kept here and not added there: that module also guards the
 * crawler, whose behaviour this file must not change.
 */
const extra = new BlockList();
for (const [net, prefix] of [
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["198.18.0.0", 15], // benchmarking
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, including 255.255.255.255
] as const) {
  extra.addSubnet(net, prefix, "ipv4");
}
const extraV6 = new BlockList();
for (const [net, prefix] of [
  ["::", 96], // IPv4-compatible (and ::, ::1)
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard
  ["2001::", 32], // Teredo
  ["2001:2::", 48], // benchmarking
  ["2001:10::", 28], // ORCHID (deprecated)
  ["2001:20::", 28], // ORCHIDv2
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["3fff::", 20], // documentation
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
] as const) {
  extraV6.addSubnet(net, prefix, "ipv6");
}
/** Only global unicast is ever allowed for IPv6. */
const globalUnicastV6 = new BlockList();
globalUnicastV6.addSubnet("2000::", 3, "ipv6");

export function isPubliclyRoutableAddress(address: string): boolean {
  const family = isIP(address);
  if (!family) return false;
  // A zone id means link-local scope.
  if (address.includes("%")) return false;
  if (isPrivateOrLoopbackHost(address)) return false;
  if (family === 4) return !extra.check(address, "ipv4");
  return globalUnicastV6.check(address, "ipv6") && !extraV6.check(address, "ipv6");
}

export type MailResolver = (host: string) => Promise<{ address: string; family: number }[] & { aaaaUnanswered?: boolean }>;

/** The part of `dns.promises.Resolver` used here. */
export interface DnsClient {
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
  cancel(): void;
}

export interface MailHostDeps {
  resolve?: MailResolver;
  dnsClient?: () => DnsClient;
  timeoutMs?: number;
  /** How long AAAA may still take once A has answered. */
  aaaaMs?: number;
}

export type ResolvedMailHost =
  | { ok: true; address: string; addresses: string[]; aaaaUnanswered?: true }
  | { ok: false; reason: "dnsFailed" | "noAddress" | "privateAddress" };

/**
 * A resolver of our own, not `dns.lookup`: lookup runs getaddrinfo in libuv's
 * small shared thread pool and cannot be cancelled, so a few hosts with a dead
 * name server would stall file and crypto work of the whole app. It also reads
 * no hosts file, which is right for a name a merchant typed.
 */
function queryWith(client: DnsClient, aaaaMs: number): MailResolver {
  const none = (error: unknown) => {
    const code = (error as { code?: string })?.code;
    if (code === "ENODATA" || code === "ENOTFOUND") return [] as string[];
    throw error;
  };
  return async (host) => {
    // AAAA only matters for the private check. We connect to the IPv4 address
    // that was checked, so an AAAA record we never see cannot be reached: a
    // name server that drops or fails AAAA queries does not fail the host.
    const six = client.resolve6(host).then(
      (list) => ({ list, unanswered: false }),
      (error: unknown) => {
        const code = (error as { code?: string })?.code;
        return { list: [] as string[], unanswered: code !== "ENODATA" && code !== "ENOTFOUND" };
      },
    );
    const v4 = await client.resolve4(host).catch(none);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const v6 = v4.length
      ? await Promise.race([
          six,
          new Promise<{ list: string[]; unanswered: boolean }>((resolve) => {
            timer = setTimeout(() => resolve({ list: [], unanswered: true }), aaaaMs);
          }),
        ])
      : // Without an A record the AAAA answer is the only address there is.
        await six;
    clearTimeout(timer);
    if (v6.unanswered) client.cancel();
    const records: { address: string; family: number }[] & { aaaaUnanswered?: boolean } = [
      ...v4.map((address) => ({ address, family: 4 })),
      ...v6.list.map((address) => ({ address, family: 6 })),
    ];
    records.aaaaUnanswered = v6.unanswered;
    return records;
  };
}

export async function resolvePublicMailHost(host: string, deps: MailHostDeps = {}): Promise<ResolvedMailHost> {
  const client = deps.resolve ? null : (deps.dnsClient?.() ?? new Resolver({ timeout: 2000, tries: 2 }));
  const resolve = deps.resolve ?? queryWith(client!, deps.aaaaMs ?? 1500);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let records: Awaited<ReturnType<MailResolver>>;
  try {
    records = await Promise.race([
      resolve(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          client?.cancel();
          reject(new Error("dns timeout"));
        }, deps.timeoutMs ?? 5000);
      }),
    ]);
  } catch {
    return { ok: false, reason: "dnsFailed" };
  } finally {
    clearTimeout(timer);
  }
  if (!records.length) return { ok: false, reason: "noAddress" };
  // ANY non-public answer refuses the host: connecting to "the good one" would
  // still leave a name that points into the network.
  if (!records.every((r) => isPubliclyRoutableAddress(r.address))) return { ok: false, reason: "privateAddress" };
  // IPv4 first: Railway has no outbound IPv6.
  const addresses = [...records].sort((a, b) => a.family - b.family).map((r) => r.address);
  return { ok: true, address: addresses[0], addresses, ...(records.aaaaUnanswered ? { aaaaUnanswered: true as const } : {}) };
}

export type MailProtocol = "imap" | "smtp";
/** `implicit` = TLS from the first byte, `starttls` = upgrade is REQUIRED. */
export type MailSecurity = "implicit" | "starttls";

/** No port 25, no plaintext, nothing else. */
export function mailPortSecurity(protocol: MailProtocol, port: number): MailSecurity | null {
  if (protocol === "imap") return port === 993 ? "implicit" : port === 143 ? "starttls" : null;
  return port === 465 ? "implicit" : port === 587 ? "starttls" : null;
}
