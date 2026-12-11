/**
 * Pre-flight checks for `npm run deploy` (scripts/deploy-minified.mjs).
 *
 * `shopify app deploy` releases the WHOLE app configuration from the TOML on
 * disk: scopes, app proxy, webhooks and `[network_access] allowed_sources`. A
 * deploy from a branch that is behind `master` therefore silently rolls back
 * whatever `master` added to the live app. That nearly happened on 2026-12-11:
 * `allowed_sources` (required by Shopify for apps that run on the online
 * store; without it the public app is delisted) was live from `master`, while
 * a feature branch checked out locally did not have it yet.
 *
 * So, before anything is minified or released:
 *   - the config must be named explicitly (`-c dev` / `-c prod`),
 *   - its TOML must declare a non-empty `[network_access] allowed_sources`,
 *   - a PROD deploy must contain every commit of `origin/master` (freshly
 *     fetched), compared by patch so that cherry-picks count,
 *   - and, because the CLI uploads the files on disk and not HEAD, a PROD
 *     deploy must have no uncommitted change to its TOML or extensions/.
 * `ALLOW_PROD_DEPLOY_NOT_FROM_MASTER=true` (exactly that string) skips only the
 * master check: for an emergency when GitHub cannot be reached, or when a
 * master commit reached this branch in a changed form (resolved cherry-pick,
 * squash), after checking `git diff origin/master HEAD -- shopify.app.prod.toml extensions/`.
 *
 * The functions here are pure; the git and file I/O lives in the wrapper.
 */

/**
 * The value of a CLI flag, or null when it is not given.
 * Accepts `-c prod`, `-c=prod`, `-cprod`, `--config prod` and `--config=prod`.
 *
 * @param {string[]} args
 * @param {string | null} short  e.g. '-c', or null when the flag has none
 * @param {string} long          e.g. '--config'
 * @returns {string | null}
 */
function flagValue(args, short, long) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === long || arg === short) {
      const next = args[i + 1];
      return next && !next.startsWith('-') ? next : null;
    }
    if (arg.startsWith(`${long}=`)) return arg.slice(long.length + 1) || null;
    if (short && arg.startsWith(short) && !arg.startsWith('--')) {
      const rest = arg.slice(short.length).replace(/^=/, '');
      return rest || null;
    }
  }
  return null;
}

/** The config name passed to `shopify app deploy`, or null when none was given. */
export function configFromArgs(args) {
  return flagValue(args, '-c', '--config');
}

/** The `--path` passed to `shopify app deploy` (the app directory), or null. */
export function pathFromArgs(args) {
  return flagValue(args, null, '--path');
}

/** The Shopify CLI's slugify: `Prod`, ` PROD ` and `prod!` all become `prod`. */
function slugify(name) {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** File name the Shopify CLI reads for a config name, built the way the CLI builds it. */
export function tomlFileForConfig(config) {
  return /^shopify\.app(\.[-\w]+)?\.toml$/.test(config) ? config : `shopify.app.${slugify(config)}.toml`;
}

/** True when the config resolves to the production TOML, however it was spelled. */
export function isProdConfig(config) {
  // Case-insensitive: `-c shopify.app.PROD.toml` passes through the CLI
  // unchanged and opens the prod TOML on Windows and macOS file systems.
  return tomlFileForConfig(config).toLowerCase() === 'shopify.app.prod.toml';
}

/**
 * Does the TOML declare at least one entry in `[network_access] allowed_sources`?
 * A deliberately small reader: the section runs until the next `[table]`
 * header, comments are stripped, and the array must hold a quoted string.
 *
 * @param {string} toml
 * @returns {boolean}
 */
export function hasAllowedSources(toml) {
  const lines = toml.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, '').trim());
  const start = lines.findIndex((line) => /^\[\s*network_access\s*\]$/.test(line));
  if (start === -1) return false;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^\[/.test(line));
  const section = (end === -1 ? rest : rest.slice(0, end)).join('\n');
  const match = /^allowed_sources\s*=\s*\[([^\]]*)\]/m.exec(section);
  if (!match) return false;
  const strings = [...match[1].matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => (m[1] ?? m[2]).trim());
  return strings.some((s) => s.length > 0);
}

/**
 * Decide whether the deploy may go ahead.
 *
 * @param {object} input
 * @param {string | null} input.config      config name from the CLI args
 * @param {string | null} input.toml        contents of that config's TOML, null if missing
 * @param {'yes' | 'no' | 'unknown' | null} input.containsMaster
 *        whether HEAD has every change of a freshly fetched origin/master (null = not checked)
 * @param {string[]} [input.missing]  `git log --oneline` lines of the master commits HEAD lacks
 * @param {string[]} [input.dirty]    `git status --porcelain` lines of the TOML and extensions/
 * @param {Record<string, string | undefined>} input.env
 * @returns {{ ok: true, warning?: string } | { ok: false, message: string }}
 */
export function checkDeploy({ config, toml, containsMaster, missing = [], dirty = [], env }) {
  if (!config) {
    return {
      ok: false,
      message:
        'No app config named. Run `npm run deploy -- -c dev --allow-updates` or `npm run deploy -- -c prod`.',
    };
  }
  const file = tomlFileForConfig(config);
  if (toml === null) {
    return { ok: false, message: `${file} not found.` };
  }
  if (!hasAllowedSources(toml)) {
    return {
      ok: false,
      message:
        `${file} has no [network_access] allowed_sources. Shopify requires it for apps that ` +
        `run on the online store and delists the public app without it. You are probably on a ` +
        `branch that is behind master: merge master first.`,
    };
  }
  if (!isProdConfig(config)) return { ok: true };

  if (dirty.length > 0) {
    return {
      ok: false,
      message:
        'Uncommitted changes in files a prod deploy uploads:\n' +
        dirty.map((line) => `     ${line}`).join('\n') +
        '\n   The CLI deploys the files on disk, not the commit. Commit or discard them first.',
    };
  }

  if (containsMaster === 'yes') return { ok: true };
  const override = env.ALLOW_PROD_DEPLOY_NOT_FROM_MASTER === 'true';
  const problem =
    containsMaster === 'no'
      ? 'HEAD lacks commits of origin/master:\n' +
        missing.map((line) => `     ${line}`).join('\n') +
        '\n   A prod deploy releases the whole app config from this checkout and would roll ' +
        'back what master has added to the live app (scopes, app proxy, webhooks, ' +
        'allowed_sources, extension code). Deploy from master, or merge master into this ' +
        'branch first.'
      : 'Could not check that HEAD contains origin/master (git fetch failed or no origin/master).';
  if (override) {
    return { ok: true, warning: `${problem} Deploying anyway: ALLOW_PROD_DEPLOY_NOT_FROM_MASTER=true.` };
  }
  return {
    ok: false,
    message:
      `${problem} Set ALLOW_PROD_DEPLOY_NOT_FROM_MASTER=true only when GitHub cannot be reached, ` +
      `or when the listed commits are in this branch in a changed form ` +
      `(check: git diff origin/master HEAD -- shopify.app.prod.toml extensions/).`,
  };
}
