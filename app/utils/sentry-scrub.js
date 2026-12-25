/**
 * Shared Sentry scrubbing + gate logic.
 *
 * Plain ESM with ZERO dependencies ON PURPOSE: server.js (which runs raw,
 * before the React Router build exists) and the TypeScript app code
 * (sentry.server.ts / sentry.client.ts) must use the EXACT SAME redaction.
 * Duplicating it caused the review findings B1/B2/R2/H2 — one module removes
 * the drift and closes the startup window where server.js sent unscrubbed
 * events.
 *
 * It was CommonJS (.cjs) until it was not loadable by `npm run dev` at all:
 * Vite's dev SSR module runner inlines a project file and evaluates it as
 * ESM, where `module` is undefined — so every route threw "module is not
 * defined" and the dev server answered 500 for the whole app. The production
 * build never showed it, because Rollup's commonjs interop runs there.
 * server.js is itself ESM (it already top-level-awaits an import), so nothing
 * needed CommonJS in the first place.
 *
 * Mirrors the "NIEMALS loggen" list from docs/architecture/LOGGING_GUIDE.md and additionally
 * strips Shopify embedded-app session material (id_token JWT, hmac, session,
 * shop) that @sentry/node's RequestData integration would otherwise attach via
 * event.request.url / query_string.
 */

// Keys whose values must never leave the server (case-insensitive substring).
const SENSITIVE_KEY =
  /(authorization|cookie|set-cookie|token|secret|password|passwd|pwd|api[-_]?key|x-shopify|access[-_]?token|refresh[-_]?token|encryption|bearer|signature|hmac|\bjwt\b|id[-_]?token|session|email)/i;
// "pass" only as a word of its own ("pass", "imap_pass", "imapPass"), so that
// "passed" or "bypass" stay readable.
const PASS_KEY = /(^|[-_.])pass($|[-_.])/i;
const CAMEL_PASS_KEY = /[a-z0-9]Pass(?![a-z])/;

function isSensitiveKey(key) {
  return SENSITIVE_KEY.test(key) || PASS_KEY.test(key) || CAMEL_PASS_KEY.test(key);
}

// Value-level redaction — catches secrets that sit in free-text (error
// messages, response bodies, URLs) where there is no sensitive *key* to match.
// Every pattern here must be linear: request paths and provider texts, i.e.
// strings an outsider chooses, run through them on the event loop. Hence each
// pattern consumes a whole run and the replacer decides, instead of starting a
// new attempt at every character.
// No look-behind in this file: it ships in the client entry chunk, and a browser
// without it (Safari/iOS below 16.4) cannot even parse that chunk.
const JWT_WORD_RE = /[A-Za-z0-9_.-]+/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?/g;
const SHOPIFY_TOKEN_RE = /\bshp(at|ca|ss|pa)_[A-Za-z0-9]+/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._-]+/gi;
// Credentials embedded in a URI, e.g. postgres://user:pass@host (Prisma error
// messages leak the DATABASE_URL with the password — review B1).
const URI_CREDENTIALS_RE = /([a-z0-9+.-]+)(:\/\/[^:@\s/]+:[^@\s/]+@)?/gi;

/** Nothing longer than this reaches a pattern, and nothing longer is sent. */
const MAX_STRING = 8 * 1024;

/** Cuts a long string, dropping the word the cut may have split (a half secret). */
function bounded(input) {
  if (input.length <= MAX_STRING) return input;
  let end = MAX_STRING;
  while (end > 0 && !' \t\r\n"\',;'.includes(input[end - 1])) end -= 1;
  return input.slice(0, end) + '…[cut]';
}

function redactJwt(word) {
  const at = word.indexOf('eyJ');
  if (at < 0 || word.slice(at).split('.', 3).length < 3) return word;
  return word.slice(0, at) + '[redacted-jwt]';
}

function redactString(input) {
  if (typeof input !== 'string' || input.length === 0) return input;
  return bounded(input)
    .replace(URI_CREDENTIALS_RE, (match, scheme, rest) => (rest ? scheme + '://[redacted]@' : match))
    .replace(JWT_WORD_RE, redactJwt)
    .replace(SHOPIFY_TOKEN_RE, '[redacted-token]')
    .replace(BEARER_RE, 'Bearer [redacted]')
    .replace(EMAIL_RE, (run, domain) => (domain ? '[redacted-email]' : run));
}

/** Drop the query string + fragment from a URL — Shopify packs id_token/hmac there. */
function stripUrl(url) {
  if (typeof url !== 'string') return url;
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut) + '?[redacted]';
}

// Attributes are recognised by name: OpenTelemetry puts the URL, its query and
// the client's address under many of them.
const IP_KEY =
  /(^|[._-])(x[-_]forwarded[-_]for|x[-_]real[-_]ip|forwarded|true[-_]client[-_]ip|cf[-_]connecting[-_]ip|client[._-]?ip|ip[_-]address|client[._]address|peer[._](addr|address|ip)|host[._]ip|remote[._-]?addr(ess)?)($|[._-])/i;
const QUERY_KEY = /(^|[._-])query([._-]string)?$/i;
const URL_KEY = /(^|[._-])(url|uri|target|href|from|to|referr?er)($|[._-])/i;
const BODY_KEY = /(^|[._-])body$/i;

/** Removes the query from every URL inside a name such as "GET /a?b=c". */
function redactName(input) {
  if (typeof input !== 'string') return input;
  return redactString(bounded(input).replace(/[?#][^\s]*/g, '?[redacted]'));
}

function scrubEntry(key, value, depth) {
  if (isSensitiveKey(key) || QUERY_KEY.test(key)) return '[redacted]';
  if (BODY_KEY.test(key) && (typeof value !== 'object' || ArrayBuffer.isView(value) || Array.isArray(value))) {
    return '[redacted]';
  }
  if (typeof value === 'string' && URL_KEY.test(key)) return redactString(stripUrl(value));
  return scrubValue(value, depth);
}

function scrubValue(value, depth) {
  depth = depth || 0;
  if (value == null) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object') return value;
  // Too deep to look at is too deep to send.
  if (depth > 8) return '[truncated]';
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth + 1));
  const out = {};
  for (const k of Object.keys(value)) {
    if (IP_KEY.test(k)) continue;
    out[k] = scrubEntry(k, value[k], depth + 1);
  }
  return out;
}

/**
 * Scrub a Sentry breadcrumb. Console breadcrumbs are dropped entirely (server
 * console.* often carries connection strings / Shopify payloads and is pure
 * noise for the free tier anyway). URL-bearing breadcrumbs get their query
 * string stripped. Returns null to drop the breadcrumb.
 */
function scrubBreadcrumbUnsafe(breadcrumb) {
  if (!breadcrumb) return breadcrumb;
  if (breadcrumb.category === 'console') return null;
  if (breadcrumb.data) {
    const d = breadcrumb.data;
    breadcrumb.data = scrubValue(d);
  }
  if (typeof breadcrumb.message === 'string') {
    breadcrumb.message = redactString(breadcrumb.message);
  }
  return breadcrumb;
}

/**
 * The single beforeSend AND beforeSendTransaction body (beforeSend alone does
 * not run for transactions). Covers everything the key-based scrub missed in
 * the review (B1): request.url/query_string, exception values, message, and
 * any user PII that slipped past sendDefaultPii:false.
 */
function scrubEventUnsafe(event) {
  if (!event) return event;

  if (event.transaction) event.transaction = redactName(event.transaction);

  if (event.request) {
    const r = event.request;
    if (typeof r.url === 'string') r.url = stripUrl(r.url);
    if (r.query_string) r.query_string = '[redacted]';
    if (r.cookies) r.cookies = '[redacted]';
    if (r.headers) r.headers = scrubValue(r.headers);
    // The request body is dropped whole, whatever its shape: the http
    // integration captures it as a string, others hand it over parsed, as a
    // Buffer or as an array, and key-based scrubbing cannot see a password or
    // a customer's text inside most of those.
    if (r.data) r.data = '[redacted]';
    // event.request.env carries REMOTE_ADDR/IP (the client IP — PII). It has
    // near-zero debugging value here, and key/value scrubbing wouldn't catch a
    // bare IP. Blank it entirely — defense-in-depth even with
    // sendDefaultPii:false (review HINWEIS).
    if (r.env) r.env = '[redacted]';
  }

  if (typeof event.message === 'string') event.message = redactString(event.message);
  // Some SDK paths populate logentry instead of message.
  if (event.logentry) {
    if (typeof event.logentry.message === 'string') {
      event.logentry.message = redactString(event.logentry.message);
    }
    if (event.logentry.params) event.logentry.params = scrubValue(event.logentry.params);
  }

  if (event.exception && Array.isArray(event.exception.values)) {
    for (const ex of event.exception.values) {
      if (!ex) continue;
      if (typeof ex.value === 'string') ex.value = redactString(ex.value);
      // RISIKO: the v8 LocalVariables(Async) default integration attaches
      // local variable VALUES to stacktrace frames — a decrypted merchant API
      // key / access token / PII held at crash time would otherwise be sent
      // verbatim. We also disable that integration server-side, but scrub here
      // too so any frame.vars from any source (incl. future SDK changes) is
      // covered. This is the most likely residual GDPR leak post-fix.
      const frames = ex.stacktrace && ex.stacktrace.frames;
      if (Array.isArray(frames)) {
        for (const f of frames) {
          if (f && f.vars) f.vars = scrubValue(f.vars);
        }
      }
    }
  }

  if (event.contexts) event.contexts = scrubValue(event.contexts);
  if (event.extra) event.extra = scrubValue(event.extra);
  if (event.tags) event.tags = scrubValue(event.tags);

  if (event.user) {
    delete event.user.email;
    delete event.user.ip_address;
    delete event.user.username;
  }

  // Transactions carry their spans beside the request.
  if (Array.isArray(event.spans)) {
    for (const span of event.spans) {
      if (!span) continue;
      if (span.data) span.data = scrubValue(span.data);
      if (typeof span.description === 'string') span.description = redactName(span.description);
    }
  }

  if (Array.isArray(event.breadcrumbs)) {
    event.breadcrumbs = event.breadcrumbs
      .map(scrubBreadcrumb)
      .filter((b) => b != null);
  }

  return event;
}

// A scrubber that throws makes the SDK send the event as it was: drop it instead.
function scrubEvent(event) {
  try {
    return scrubEventUnsafe(event);
  } catch {
    return null;
  }
}

function scrubBreadcrumb(breadcrumb) {
  try {
    return scrubBreadcrumbUnsafe(breadcrumb);
  } catch {
    return null;
  }
}

/**
 * The single hard gate. Sentry is active ONLY in real production. Re-used by
 * server.js and the app modules so the rule cannot drift (review H2).
 */
function sentryEnabled() {
  return process.env.APP_ENV === 'production' && !!process.env.SENTRY_DSN;
}

export {
  redactString,
  stripUrl,
  scrubValue,
  scrubBreadcrumb,
  scrubEvent,
  sentryEnabled,
};
