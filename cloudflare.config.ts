import { readFileSync } from "node:fs";
import { bindings, defineConfig, triggers } from "cf/config";
import { parse } from "jsonc-parser";

type SiteEnvironment = {
  name: string;
  d1_databases: {
    binding: string;
    database_name: string;
    database_id?: string;
  }[];
  r2_buckets: { bucket_name: string }[];
  kv_namespaces: { id: string }[];
  routes?: { pattern: string; custom_domain: boolean }[];
  vars: Record<string, string>;
  triggers: { crons: string[] };
  workers_dev?: boolean;
  preview_urls?: boolean;
};

const config: SiteEnvironment & {
  account_id: string;
  main: string;
  compatibility_date: string;
  compatibility_flags: string[];
  observability: { enabled: boolean };
  env: Record<"staging" | "production", SiteEnvironment>;
} = parse(readFileSync("wrangler.jsonc", "utf8"));

// Share resource IDs with the existing Wrangler data/restore commands.
// Normal builds are local; only the guarded deploy script selects a live target.
export default defineConfig(() => {
  const target = process.env.ESKRIDGE_DEPLOY_TARGET;
  if (target !== undefined && target !== "staging" && target !== "production")
    throw new Error("Invalid ESKRIDGE_DEPLOY_TARGET.");
  const site = target ? config.env[target] : config;
  const [database] = site.d1_databases;
  return {
    accountId: config.account_id,
    worker: {
      name: site.name,
      entrypoint: config.main,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      observability: config.observability,
      domains: site.routes?.map(({ pattern, custom_domain }) => {
        if (!custom_domain) throw new Error("Expected a custom domain.");
        return pattern;
      }),
      workersDev: site.workers_dev,
      previewUrls: site.preview_urls,
      triggers: site.triggers.crons.map((schedule) =>
        triggers.scheduled({ schedule }),
      ),
      env: {
        ...Object.fromEntries(
          Object.entries(site.vars).map(([key, value]) => [
            key,
            bindings.text(value),
          ]),
        ),
        ASSETS: bindings.assets(),
        DB: bindings.d1({
          name: database.database_name,
          // Match Wrangler’s binding-derived ID for the existing local D1 data.
          id: database.database_id ?? database.binding,
        }),
        MEDIA: bindings.r2({ name: site.r2_buckets[0].bucket_name }),
        SESSION: bindings.kv({ id: site.kv_namespaces[0].id }),
        IMAGES: bindings.images(),
      },
    },
  };
});
