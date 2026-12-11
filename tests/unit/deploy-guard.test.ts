import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkDeploy,
  configFromArgs,
  hasAllowedSources,
  isProdConfig,
  pathFromArgs,
  tomlFileForConfig,
} from "../../scripts/deploy-guard.mjs";

const root = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

const WITH_SOURCES = `
name = "x"

[network_access]
# comment
allowed_sources = [
  "https://www.youtube.com", # trailing comment
]

[auth]
redirect_urls = [ "https://a" ]
`;

const WITHOUT_SECTION = `
name = "x"

[app_proxy]
url = "https://a/proxy"
`;

describe("configFromArgs", () => {
  it("reads every spelling of the config flag", () => {
    expect(configFromArgs(["-c", "prod"])).toBe("prod");
    expect(configFromArgs(["-c=prod"])).toBe("prod");
    expect(configFromArgs(["--config", "dev", "--allow-updates"])).toBe("dev");
    expect(configFromArgs(["--allow-updates", "--config=shopify.app.prod.toml"])).toBe("shopify.app.prod.toml");
    expect(configFromArgs(["-cprod"])).toBe("prod");
  });
  it("reads --path, which has no short form", () => {
    expect(pathFromArgs(["-c", "prod", "--path", "../app"])).toBe("../app");
    expect(pathFromArgs(["--path=../app"])).toBe("../app");
    expect(pathFromArgs(["-c", "prod"])).toBeNull();
  });
  it("returns null when no config is named", () => {
    expect(configFromArgs([])).toBeNull();
    expect(configFromArgs(["--allow-updates"])).toBeNull();
    expect(configFromArgs(["-c"])).toBeNull();
    expect(configFromArgs(["-c", "--force"])).toBeNull();
    expect(configFromArgs(["-c="])).toBeNull();
  });
});

describe("config names", () => {
  it("maps names to the TOML the CLI reads", () => {
    expect(tomlFileForConfig("prod")).toBe("shopify.app.prod.toml");
    expect(tomlFileForConfig("shopify.app.dev.toml")).toBe("shopify.app.dev.toml");
  });
  it("builds the file name the way the CLI does (lower case, slugified)", () => {
    expect(tomlFileForConfig("Prod")).toBe("shopify.app.prod.toml");
    expect(tomlFileForConfig(" PROD ")).toBe("shopify.app.prod.toml");
    expect(tomlFileForConfig("prod!")).toBe("shopify.app.prod.toml");
    expect(tomlFileForConfig("my_dev")).toBe("shopify.app.my-dev.toml");
  });
  it("recognises prod however the CLI would resolve it", () => {
    for (const name of ["prod", "Prod", "PROD", " prod", "prod!", "shopify.app.prod.toml", "shopify.app.PROD.toml"]) {
      expect(isProdConfig(name)).toBe(true);
    }
    expect(isProdConfig("dev")).toBe(false);
    expect(isProdConfig("production")).toBe(false);
  });
});

describe("hasAllowedSources", () => {
  it("accepts a section with at least one source", () => {
    expect(hasAllowedSources(WITH_SOURCES)).toBe(true);
    expect(hasAllowedSources('[network_access]\r\nallowed_sources = ["https://a.com"]\r\n')).toBe(true);
  });
  it("rejects a missing section, an empty list or a commented-out list", () => {
    expect(hasAllowedSources(WITHOUT_SECTION)).toBe(false);
    expect(hasAllowedSources("[network_access]\nallowed_sources = []\n")).toBe(false);
    expect(hasAllowedSources('[network_access]\n# allowed_sources = ["https://a.com"]\n')).toBe(false);
  });
  it("rejects a list of empty strings and accepts a spaced table header", () => {
    expect(hasAllowedSources('[network_access]\nallowed_sources = ["", ""]\n')).toBe(false);
    expect(hasAllowedSources('[network_access]\nallowed_sources = [" "]\n')).toBe(false);
    expect(hasAllowedSources('[ network_access ]\nallowed_sources = ["https://a.com"]\n')).toBe(true);
  });
  it("does not take allowed_sources from another table", () => {
    expect(hasAllowedSources('[network_access]\n\n[other]\nallowed_sources = ["https://a.com"]\n')).toBe(false);
  });
  it("holds for both TOMLs in the repo", () => {
    expect(hasAllowedSources(read("shopify.app.prod.toml"))).toBe(true);
    expect(hasAllowedSources(read("shopify.app.dev.toml"))).toBe(true);
  });
});

describe("checkDeploy", () => {
  const env = {};

  it("requires an explicit config", () => {
    const v = checkDeploy({ config: null, toml: null, containsMaster: null, env });
    expect(v.ok).toBe(false);
  });

  it("stops when the TOML is missing or lacks allowed_sources, for dev and prod alike", () => {
    expect(checkDeploy({ config: "dev", toml: null, containsMaster: null, env }).ok).toBe(false);
    for (const config of ["dev", "prod"]) {
      const v = checkDeploy({ config, toml: WITHOUT_SECTION, containsMaster: "yes", env });
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.message).toContain("allowed_sources");
    }
  });

  it("lets dev deploy from any branch", () => {
    expect(checkDeploy({ config: "dev", toml: WITH_SOURCES, containsMaster: null, env }).ok).toBe(true);
  });

  it("lets prod deploy when HEAD contains origin/master", () => {
    expect(checkDeploy({ config: "prod", toml: WITH_SOURCES, containsMaster: "yes", env })).toEqual({ ok: true });
  });

  it("stops prod when the files it uploads have uncommitted changes, even with the override", () => {
    const v = checkDeploy({
      config: "prod",
      toml: WITH_SOURCES,
      containsMaster: "yes",
      dirty: [" M shopify.app.prod.toml"],
      env: { ALLOW_PROD_DEPLOY_NOT_FROM_MASTER: "true" },
    });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.message).toContain("shopify.app.prod.toml");
    expect(checkDeploy({ config: "dev", toml: WITH_SOURCES, containsMaster: null, dirty: [" M x"], env }).ok).toBe(true);
  });

  it("stops prod when HEAD is behind master or the check failed", () => {
    for (const containsMaster of ["no", "unknown", null] as const) {
      const v = checkDeploy({ config: "prod", toml: WITH_SOURCES, containsMaster, env });
      expect(v.ok).toBe(false);
    }
    const behind = checkDeploy({
      config: "shopify.app.prod.toml",
      toml: WITH_SOURCES,
      containsMaster: "no",
      missing: ["e22ab684 Declare storefront network access"],
      env,
    });
    expect(behind.ok).toBe(false);
    if (!behind.ok) {
      expect(behind.message).toContain("origin/master");
      expect(behind.message).toContain("e22ab684 Declare storefront network access");
    }
  });

  it("only the exact string true overrides the master check, and never the allowed_sources check", () => {
    for (const v of ["1", "TRUE", "yes", "", " true"]) {
      const r = checkDeploy({
        config: "prod",
        toml: WITH_SOURCES,
        containsMaster: "no",
        env: { ALLOW_PROD_DEPLOY_NOT_FROM_MASTER: v },
      });
      expect(r.ok).toBe(false);
    }
    const allowed = checkDeploy({
      config: "prod",
      toml: WITH_SOURCES,
      containsMaster: "no",
      env: { ALLOW_PROD_DEPLOY_NOT_FROM_MASTER: "true" },
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) expect(allowed.warning).toContain("ALLOW_PROD_DEPLOY_NOT_FROM_MASTER");
    const noSources = checkDeploy({
      config: "prod",
      toml: WITHOUT_SECTION,
      containsMaster: "no",
      env: { ALLOW_PROD_DEPLOY_NOT_FROM_MASTER: "true" },
    });
    expect(noSources.ok).toBe(false);
  });
});
