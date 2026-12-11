#!/usr/bin/env node
/**
 * `shopify app deploy` wrapper that minifies the theme app extension Liquid
 * (blocks AND snippets)
 * for the duration of the deploy and always restores the commented sources.
 *
 * WHY A WRAPPER AND NOT pre/post SCRIPTS
 * --------------------------------------
 * A theme app extension has no build output directory — the CLI uploads
 * `extensions/storefront/blocks/*.liquid` and `snippets/*.liquid` in place. So the minified form has to
 * exist on disk while the CLI runs, and something has to put the originals back
 * even when the deploy crashes or is Ctrl-C'd. npm `pre*`/`post*` scripts cannot
 * do that (`post` never runs on failure), so the whole cycle lives in one
 * process with the restore in a `finally` plus an `exit` backstop.
 *
 * The minified blocks therefore never survive the command and must never be
 * committed: `blocks/` and `snippets/` stay fully commented in git.
 *
 * USAGE
 *   npm run deploy -- -c dev --allow-updates
 *   npm run deploy -- -c prod
 * Every argument is passed straight through to `shopify app deploy`.
 *
 * Before anything is minified, deploy-guard.mjs checks that a config is named,
 * that its TOML declares `[network_access] allowed_sources`, and that a prod
 * deploy has every commit of origin/master: the CLI releases the whole app
 * config from this checkout, so an older branch would roll the live app back.
 *
 * Set SHOPIFY_CLI_BIN to override the executable (used by tooling/tests to
 * exercise the minify → restore cycle without releasing a version).
 *
 * All filesystem work is synchronous on purpose: the restore path has to be
 * safe to run from a signal handler and from `process.on('exit')`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkDeploy, configFromArgs, isProdConfig, pathFromArgs, tomlFileForConfig } from './deploy-guard.mjs';
import {
  LIQUID_DIRS,
  LIQUID_LIMIT_BYTES,
  LIQUID_TARGET_BYTES,
  buildReport,
  printReport,
} from './minify-liquid-blocks.mjs';

const CLI_BIN = process.env.SHOPIFY_CLI_BIN || 'shopify';
const IS_WINDOWS = process.platform === 'win32';

/** @type {Map<string, string>} absolute path → original contents */
const originals = new Map();
let restored = false;

/** Put every commented source back. Idempotent and safe to call twice. */
function restore() {
  if (restored || originals.size === 0) return;
  restored = true;
  let failed = 0;
  for (const [path, contents] of originals) {
    try {
      writeFileSync(path, contents, 'utf8');
    } catch (err) {
      failed++;
      console.error(`[deploy-minified] FAILED to restore ${path}: ${err.message}`);
    }
  }
  if (failed > 0) {
    console.error(
      `[deploy-minified] ${failed} block(s) are still minified on disk. ` +
        `Run \`git checkout -- ${'extensions/storefront/blocks extensions/storefront/snippets'}\` to recover the sources.`,
    );
  } else {
    console.log(`[deploy-minified] restored ${originals.size} commented block source(s).`);
  }
}

/**
 * `cmd.exe` does not quote arguments for us, and Node does not either when
 * `shell: true`. Only wrap what actually needs it so `-c dev` stays readable.
 */
function quoteForWindowsShell(arg) {
  return /[\s"^&|<>()%!]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

/**
 * Run the Shopify CLI with inherited stdio and resolve with its exit code.
 *
 * @param {string[]} args
 * @returns {Promise<number>}
 */
function runShopify(args) {
  const argv = ['app', 'deploy', ...args];
  console.log(`\n[deploy-minified] ${CLI_BIN} ${argv.join(' ')}\n`);

  // On Windows the CLI is a `.cmd` shim, which Node refuses to spawn directly
  // since the 20.12 argument-injection fix — it has to go through the shell.
  const child = IS_WINDOWS
    ? spawn(quoteForWindowsShell(CLI_BIN), argv.map(quoteForWindowsShell), {
        stdio: 'inherit',
        shell: true,
      })
    : spawn(CLI_BIN, argv, { stdio: 'inherit' });

  return new Promise((resolvePromise, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      // A signalled child has no numeric code; report the conventional 128+n.
      if (code === null) resolvePromise(signal === 'SIGINT' ? 130 : 1);
      else resolvePromise(code);
    });
  });
}

/**
 * Fetch origin/master and list its commits whose change is not in HEAD.
 * Compared by patch (`--cherry-pick`), not by ancestry: master's fixes reach
 * develop as cherry-picks and master's "Merge develop into master" commits
 * never do, so an ancestry check would refuse every deploy from develop.
 * Merge commits are skipped; their content arrives through their parents.
 *
 * The explicit refspec updates origin/master even in a single-branch clone.
 *
 * @param {string} cwd  the app directory being deployed
 * @returns {{ containsMaster: 'yes' | 'no' | 'unknown' | 'interrupted', missing: string[] }}
 */
function masterCommitsMissingFromHead(cwd) {
  const fetch = spawnSync(
    'git',
    ['fetch', '--quiet', 'origin', '+refs/heads/master:refs/remotes/origin/master'],
    { cwd, stdio: 'inherit', timeout: 60_000 },
  );
  // A timeout also kills git with a signal; that is "GitHub unreachable", not Ctrl-C.
  if (fetch.signal && !fetch.error) return { containsMaster: 'interrupted', missing: [] };
  if (fetch.status !== 0) return { containsMaster: 'unknown', missing: [] };
  const log = spawnSync(
    'git',
    ['log', '--oneline', '--no-merges', '--cherry-pick', '--right-only', 'HEAD...origin/master'],
    { cwd, encoding: 'utf8' },
  );
  if (log.status !== 0) return { containsMaster: 'unknown', missing: [] };
  const missing = log.stdout.split(/\r?\n/).filter(Boolean);
  return { containsMaster: missing.length === 0 ? 'yes' : 'no', missing };
}

/** Let pending signal handlers run: Node delivers SIGINT only from the event loop. */
const yieldToSignals = () => new Promise((resolveYield) => setImmediate(resolveYield));

/** Run the pre-flight checks of deploy-guard.mjs. Resolves false when the deploy must stop. */
async function preflight(passthrough) {
  const cwd = pathFromArgs(passthrough) || process.cwd();
  const config = configFromArgs(passthrough);
  const file = config ? join(cwd, tomlFileForConfig(config)) : null;
  const toml = file && existsSync(file) ? readFileSync(file, 'utf8') : null;
  const prod = Boolean(config && isProdConfig(config));
  let dirty = [];
  if (prod) {
    // Lower case: git pathspecs are case-sensitive, the file system here is not.
    const tomlPath = tomlFileForConfig(config).toLowerCase();
    const status = spawnSync('git', ['status', '--porcelain', '--', tomlPath, 'extensions/'], {
      cwd,
      encoding: 'utf8',
    });
    dirty = status.status === 0 ? status.stdout.split(/\r?\n/).filter(Boolean) : ['(git status failed)'];
  }
  const { containsMaster, missing } = prod
    ? masterCommitsMissingFromHead(cwd)
    : { containsMaster: null, missing: [] };
  // Ctrl-C during the fetch must stop the deploy, also with the override set.
  await yieldToSignals();
  if (signalled || containsMaster === 'interrupted') {
    console.error('\n[deploy-minified] interrupted before the deploy. Nothing was minified or deployed.\n');
    return false;
  }
  const verdict = checkDeploy({ config, toml, containsMaster, missing, dirty, env: process.env });
  if (!verdict.ok) {
    console.error(`\n❌ [deploy-minified] ${verdict.message}\n   Nothing was minified and nothing was deployed.\n`);
    return false;
  }
  if (verdict.warning) console.warn(`\n⚠️  [deploy-minified] ${verdict.warning}\n`);
  return true;
}

async function main() {
  const passthrough = process.argv.slice(2);

  if (!(await preflight(passthrough))) return 1;

  const report = buildReport();
  if (report.blocks.length === 0) {
    console.error(`[deploy-minified] no *.liquid files found in ${LIQUID_DIRS.join(', ')}`);
    return 1;
  }

  console.log(`\n[deploy-minified] minifying ${report.blocks.length} block(s)\n`);
  printReport(report);

  if (report.minifiedBytes >= LIQUID_LIMIT_BYTES) {
    console.error(
      `\n❌ Minified Liquid is ${report.minifiedBytes} bytes, at or over Shopify's ` +
        `${LIQUID_LIMIT_BYTES} byte per-extension limit. Nothing was written and nothing ` +
        `was deployed — the CLI would only fail with ` +
        `"Extension Liquid content size exceeds 100 KB limit".\n` +
        `   Move markup or data into extensions/storefront/assets/ (assets are served ` +
        `statically and do not count against this budget).\n`,
    );
    return 1;
  }
  if (report.minifiedBytes >= LIQUID_TARGET_BYTES) {
    console.warn(
      `\n⚠️  Only ${LIQUID_LIMIT_BYTES - report.minifiedBytes} bytes of headroom left ` +
        `(safety margin is ${LIQUID_LIMIT_BYTES - LIQUID_TARGET_BYTES} bytes). Deploying anyway.\n`,
    );
  }

  // Stash the sources BEFORE the first write, so the restore map is always
  // complete even if a later write fails halfway through.
  for (const block of report.blocks) originals.set(block.path, block.original);

  try {
    for (const block of report.blocks) {
      if (block.minified !== block.original) writeFileSync(block.path, block.minified, 'utf8');
    }
    // A Ctrl-C between the checks and here stops before anything is released.
    await yieldToSignals();
    if (signalled) {
      console.error('\n[deploy-minified] interrupted before the deploy. Nothing was deployed.\n');
      return 130;
    }
    return await runShopify(passthrough);
  } finally {
    restore();
  }
}

// Keep Ctrl-C from killing us before `finally` runs: the child receives the
// same signal from the terminal, so the awaited deploy settles on its own and
// the normal restore path takes over. A second signal means "now", so restore
// synchronously and leave.
let signalled = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (signalled) {
      restore();
      process.exit(130);
    }
    signalled = true;
    console.log(`\n[deploy-minified] ${signal} received — waiting for the CLI to stop, then restoring sources…`);
  });
}

// Last-resort backstop for paths `finally` cannot cover (uncaught exception,
// explicit process.exit deeper in the stack).
process.on('exit', restore);

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`\n[deploy-minified] ${err?.message ?? err}`);
    if (err?.code === 'ENOENT') {
      console.error(
        `[deploy-minified] "${CLI_BIN}" was not found on PATH. Install the Shopify CLI ` +
          `(npm i -g @shopify/cli) or set SHOPIFY_CLI_BIN.`,
      );
    }
    process.exitCode = 1;
  });
