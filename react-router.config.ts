import type { Config } from "@react-router/dev/config";

// True for `react-router dev` only, read off the command itself. NODE_ENV is not
// enough: a build made with NODE_ENV=development would ship the exception below.
const isDevServer = process.argv[2] === "dev";

// Replaces remix.config.js. The old file's appDirectory/serverBuildPath/
// assetsBuildDirectory/publicPath values were the Vite-era defaults and are no
// longer configured here — React Router builds to build/server + build/client,
// which is what server.js and scripts/strip-client-sourcemaps.mjs already read.
export default {
  ssr: true,
  // React Router compares the scheme of the Origin header too (since 7.18.3).
  // Its dev server always sees http://, so form and fetcher saves through an
  // https tunnel (allowed in vite.config.ts) would answer 400. This lets in any
  // trycloudflare tunnel, which is acceptable for local development only. The
  // deployed server gets the real scheme from the proxy (server.js, `trust
  // proxy`) and needs nothing.
  ...(isDevServer ? { allowedActionOrigins: ["*.trycloudflare.com"] } : {}),
} satisfies Config;
