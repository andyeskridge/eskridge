import { readFile, writeFile } from "node:fs/promises";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { parse } from "jsonc-parser";
import {
  bun,
  cfApi,
  environment,
  loadResources,
  migrationReport,
  run,
} from "./cloudflare";
import { commentSettings, legacyRedirects } from "./native-cms";
import { validateRecoveryManifest } from "./recovery-manifest";
import { verifyLive } from "./verify-live";

const target = environment(process.argv[2]);
if (target === "production") {
  const branch = (
    await run(["git", "branch", "--show-current"], {}, true)
  ).trim();
  if (
    branch !== "main" ||
    (process.env.GITHUB_REF && process.env.GITHUB_REF !== "refs/heads/main")
  )
    throw new Error("Production deployments require main.");
}
const resources = await loadResources(target);
const recovery = process.env.EMDASH_RECOVERY_UPLOAD === "49977202963";
async function productionHealth() {
  const health = await fetch(new URL("/health.json", resources.siteUrl), {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  const state = (await health.json()) as {
    environment?: string;
    readOnly?: boolean;
  };
  if (
    !health.ok ||
    state.environment !== "production" ||
    typeof state.readOnly !== "boolean"
  )
    throw new Error("Could not confirm the production write state.");
  return state;
}
async function verifyRecoverySource() {
  if (
    target !== "production" ||
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    process.env.GITHUB_REF !== "refs/heads/main" ||
    !process.env.RELEASE_MUTATION_MARKER ||
    !(await productionHealth()).readOnly
  )
    throw new Error(
      "The one-time recovery upload requires paused production on main.",
    );

  const workerPath = `/workers/scripts/${resources.worker}`;
  const paused = "637bd6ae-814f-46ee-be52-5106bf9af0d4";
  const backup = "emdash-production-49977202963-1.tar.gz.age";
  const bucket = "/r2/buckets/eskridge-emdash-private-recovery";
  const [deployments, version, listing, managed, custom] = await Promise.all([
    cfApi<{
      deployments?: {
        versions?: { version_id: string; percentage: number }[];
      }[];
    }>(resources.accountId, `${workerPath}/deployments`),
    cfApi<{ resources?: { script?: { etag?: string } } }>(
      resources.accountId,
      `${workerPath}/versions/${paused}`,
    ),
    cfApi<{ key: string; etag: string; size: number }[]>(
      resources.accountId,
      `${bucket}/objects?prefix=${backup}`,
    ),
    cfApi<{ enabled?: boolean }>(
      resources.accountId,
      `${bucket}/domains/managed`,
    ),
    cfApi<{ domains?: unknown[] }>(
      resources.accountId,
      `${bucket}/domains/custom`,
    ),
  ]);
  const serving = deployments.deployments?.[0]?.versions;
  if (
    serving?.length !== 1 ||
    serving[0].version_id !== paused ||
    serving[0].percentage !== 100 ||
    version.resources?.script?.etag !==
      "62f34c63585a619ac34e20044e1f15169fbcb6928be38cb47577a3530971d931" ||
    managed.enabled !== false ||
    custom.domains?.length !== 0 ||
    !listing.some(
      (item) =>
        item.key === backup &&
        item.etag === "18f28a81a737e4883930ff9b8e1a00b9" &&
        item.size === 417538,
    )
  )
    throw new Error(
      "Recovery source Worker or verified private backup has changed.",
    );
}
if (target === "production") {
  if (!process.env.RELEASE_MUTATION_MARKER && !recovery) {
    const health = await productionHealth();
    if (health.readOnly)
      throw new Error("Production is paused; use the guarded recovery path.");
  }
  if (recovery) await verifyRecoverySource();
} else if (recovery) {
  throw new Error("Recovery upload is production-only.");
}
const secrets = await cfApi<{ name: string }[]>(
  resources.accountId,
  `/workers/scripts/${resources.worker}/secrets`,
);
for (const name of [
  "EMDASH_ENCRYPTION_KEY",
  "SETUP_ACCESS_TOKEN",
  "TURNSTILE_SECRET_KEY",
])
  if (!secrets.some((item) => item.name === name))
    throw new Error(
      `Missing runtime secret ${name}. Set it with wrangler secret put --env ${target}.`,
    );
const config = parse(await readFile("wrangler.jsonc", "utf8"));
if (!config.env[target].vars.TURNSTILE_SITE_KEY)
  throw new Error("Configure the environment's public TURNSTILE_SITE_KEY.");
await bun(["run", "build"], {
  ESKRIDGE_DEPLOY_TARGET: target,
  SITE_URL: resources.siteUrl,
});
const artifact = await readBuildOutput(process.cwd());
const output = artifact.workers.default.config;
const bindings = output.env;
if (
  artifact.rootConfig.settings?.accountId !== resources.accountId ||
  output.name !== resources.worker ||
  bindings?.DB?.type !== "d1" ||
  bindings.DB.id !== resources.databaseId ||
  bindings?.MEDIA?.type !== "r2" ||
  bindings.MEDIA.name !== resources.mediaBucket ||
  bindings?.SESSION?.type !== "kv" ||
  bindings.SESSION.id !== resources.sessionNamespaceId ||
  bindings?.SITE_ENV?.type !== "text" ||
  bindings.SITE_ENV.value !== target ||
  bindings?.SITE_URL?.type !== "text" ||
  bindings.SITE_URL.value !== resources.siteUrl
)
  throw new Error(
    "Cloudflare build output does not match the pinned deployment target.",
  );
const deploy = ["run", "cf", "deploy", "--prebuilt", "--no-provision"];
await bun([...deploy, "--dry-run"]);
const report = await migrationReport(target, resources, "status");
if (recovery && report.pending.length)
  throw new Error("Recovery cannot apply database migrations.");
if (report.pending.length && report.knownApplied.length) {
  const backupPath = process.env.RECOVERY_MANIFEST;
  if (!backupPath)
    throw new Error(
      "Schema changes require RECOVERY_MANIFEST from a matching SQL/media/key backup.",
    );
  const backup = JSON.parse(await readFile(backupPath, "utf8"));
  validateRecoveryManifest(backup, resources);
}
const mutationMarker = process.env.RELEASE_MUTATION_MARKER;
const markMutation = async () => {
  if (mutationMarker)
    await writeFile(mutationMarker, "attempted\n", { mode: 0o600 });
};
if (report.pending.length) await markMutation();
if (recovery) {
  console.log(
    "Recovery upload only; all required migrations are already applied.",
  );
} else {
  const applied = await migrationReport(target, resources, "apply");
  console.log(`Migrations applied: ${applied.executed.join(", ") || "none"}`);
}
await migrationReport(target, resources, "check");
// A code deploy must not remove legacy routing before the one-time native
// configuration migration has completed on an initialized CMS.
if (report.knownApplied.length) {
  const state = await cfApi<{ results: Record<string, unknown>[] }[]>(
    resources.accountId,
    `/d1/database/${resources.databaseId}/query`,
    "POST",
    {
      sql: "SELECT slug, comments_enabled, comments_moderation, comments_auto_approve_users FROM _emdash_collections",
    },
  );
  const collections = state.flatMap((item) => item.results);
  if (collections.length) {
    for (const [slug, expected] of Object.entries(commentSettings)) {
      const row = collections.find((item) => item.slug === slug);
      if (
        !row ||
        row.comments_enabled !== Number(expected.commentsEnabled) ||
        (slug === "posts" &&
          (row.comments_moderation !== "all" ||
            row.comments_auto_approve_users !== 0))
      )
        throw new Error(
          "Save native comment settings with configure:cms before deployment.",
        );
    }
    const redirects = await cfApi<{ results: { source: string }[] }[]>(
      resources.accountId,
      `/d1/database/${resources.databaseId}/query`,
      "POST",
      { sql: "SELECT source FROM _emdash_redirects" },
    );
    const sources = new Set(
      redirects.flatMap((item) => item.results.map((rule) => rule.source)),
    );
    if (legacyRedirects.some((rule) => !sources.has(rule.source)))
      throw new Error(
        "Install native legacy redirects with configure:cms before deployment.",
      );
  }
}
if (recovery) await verifyRecoverySource();
await markMutation();
await bun(recovery ? [...deploy, "--force"] : deploy);
await migrationReport(target, resources, "check");
const { subdomain } = await cfApi<{ subdomain: string }>(
  resources.accountId,
  "/workers/subdomain",
);
const healthUrl = `https://${resources.worker}.${subdomain}.workers.dev/writing`;
let health: Response | undefined;
for (let attempt = 1; attempt <= 6; attempt++) {
  health = await fetch(healthUrl, {
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
  });
  if (![404, 502, 503, 504].includes(health.status) || attempt === 6) break;
  await health.body?.cancel();
  console.log(
    `Deployment route returned HTTP ${health.status}; checking again in 10 seconds (${attempt}/6).`,
  );
  await Bun.sleep(10000);
}
if (
  health?.status !== 200 ||
  (target === "staging" &&
    !health.headers.get("X-Robots-Tag")?.includes("noindex"))
)
  throw new Error(
    `Deployment health check failed (HTTP ${health?.status ?? "unavailable"}); consult recovery runbook.`,
  );
console.log(`${target} deployed and checked: ${resources.siteUrl}`);
if (target === "production")
  await verifyLive(resources, Boolean(mutationMarker));
await writeFile(
  `deployment/release-${target}.json`,
  JSON.stringify(
    {
      commit: (await run(["git", "rev-parse", "HEAD"], {}, true)).trim(),
      deployedAt: new Date().toISOString(),
    },
    null,
    2,
  ),
);
