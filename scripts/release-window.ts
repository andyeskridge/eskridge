import { randomUUID } from "node:crypto";
import { appendFile, writeFile } from "node:fs/promises";
import { verifyEmptyMedia } from "./backup-preflight";
import { cfApi, loadResources, type Resources } from "./cloudflare";
import { verifyLive } from "./verify-live";

async function workerVersion(resources: Resources): Promise<string> {
  const result = await cfApi<{
    deployments?: { versions?: { version_id: string; percentage: number }[] }[];
  }>(resources.accountId, `/workers/scripts/${resources.worker}/deployments`);
  const versions = result.deployments?.[0]?.versions;
  if (versions?.length !== 1 || versions[0].percentage !== 100)
    throw new Error("Release requires a single serving Worker version.");
  return versions[0].version_id;
}

async function waitForNewVersion(resources: Resources, previous: string) {
  for (let i = 0; i < 10; i++) {
    const current = await workerVersion(resources);
    if (
      current !== previous &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(current)
    )
      return current;
    await Bun.sleep(1500);
  }
  throw new Error("Cloudflare did not confirm the new serving Worker version.");
}

async function waitForHealth(
  resources: Resources,
  readOnly: boolean,
): Promise<void> {
  const url = new URL("/health.json", resources.siteUrl);
  for (let i = 0; i < 12; i++) {
    try {
      url.searchParams.set("release-health", String(Date.now()));
      const response = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      const body = (await response.json()) as {
        environment?: string;
        readOnly?: boolean;
      };
      if (
        response.ok &&
        body.environment === "production" &&
        body.readOnly === readOnly
      )
        return;
    } catch {
      // Allow the new Worker version time to propagate.
    }
    await Bun.sleep(2500);
  }
  throw new Error(`The production site did not confirm readOnly=${readOnly}.`);
}

async function requireNoEncryptedSettings(resources: Resources): Promise<void> {
  const result = await cfApi<{ results: { encrypted: number }[] }[]>(
    resources.accountId,
    `/d1/database/${resources.databaseId}/query`,
    "POST",
    {
      sql: "SELECT count(*) AS encrypted FROM options WHERE instr(CAST(value AS TEXT), '$emdash') > 0 AND instr(CAST(value AS TEXT), 'plugin-setting') > 0",
    },
  );
  if (result?.[0]?.results?.[0]?.encrypted !== 0)
    throw new Error(
      "Production has encrypted plugin settings; do not replace the lost key.",
    );
}

async function putSecret(
  resources: Resources,
  name: "SITE_READ_ONLY",
  text: string,
) {
  try {
    await cfApi(
      resources.accountId,
      `/workers/scripts/${resources.worker}/secrets`,
      "PUT",
      { name, type: "secret_text", text },
    );
  } catch {
    // Never let an API error echo a submitted credential into CI logs.
    throw new Error(`Cloudflare did not confirm the ${name} update.`);
  }
}

async function applyEscrow(
  resources: Resources,
  key: string,
  paused: string,
): Promise<string> {
  const tag = `emdash-escrow-${randomUUID()}`;
  const latestPath = `/workers/workers/${resources.worker}/versions/latest`;
  const latest = await cfApi<{ id?: string }>(resources.accountId, latestPath);
  if (latest.id !== paused || (await workerVersion(resources)) !== paused)
    throw new Error("The latest Worker is not the pinned paused version.");

  let updated: { id?: string };
  try {
    // The versions API returns the ID of this exact patch, even for an
    // unchanged secret. The legacy secrets endpoint may omit the tag.
    updated = await cfApi(
      resources.accountId,
      `${latestPath}?deploy=true`,
      "PATCH",
      {
        env: {
          EMDASH_ENCRYPTION_KEY: { type: "secret_text", text: key },
        },
        annotations: { "workers/tag": tag },
      },
      "application/merge-patch+json",
    );
  } catch {
    // Do not let an API error echo a submitted credential into CI logs.
    throw new Error("Cloudflare did not confirm the escrow version update.");
  }
  if (
    !updated?.id ||
    updated.id === paused ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(updated.id)
  )
    throw new Error("Cloudflare did not return a new escrow Worker version.");

  const version = await waitForNewVersion(resources, paused);
  if (version !== updated.id)
    throw new Error("An unexpected Worker is serving after the escrow update.");
  const metadata = await cfApi<{
    annotations?: Record<string, string>;
    resources?: { bindings?: { name: string; type: string }[] };
  }>(
    resources.accountId,
    `/workers/scripts/${resources.worker}/versions/${version}`,
  );
  const bindings = metadata.resources?.bindings ?? [];
  if (
    metadata.annotations?.["workers/tag"] !== tag ||
    !["EMDASH_ENCRYPTION_KEY", "SITE_READ_ONLY"].every((name) =>
      bindings.some(
        (binding) => binding.name === name && binding.type === "secret_text",
      ),
    )
  )
    throw new Error("The serving Worker does not match the escrow update.");
  return version;
}

if (
  process.env.GITHUB_REF !== "refs/heads/main" ||
  process.env.GITHUB_ACTIONS !== "true"
)
  throw new Error(
    "Run the production release from the protected main workflow.",
  );
const resources = await loadResources("production");
if (process.argv[2] === "resume") {
  await putSecret(resources, "SITE_READ_ONLY", "0");
  await waitForHealth(resources, false);
  if (process.env.VERIFY_RELEASE === "1") await verifyLive(resources);
  console.log("The site is writable and healthy.");
} else if (process.argv[2] === "start") {
  const key = process.env.ESCROW_KEY;
  const expected = process.env.EXPECTED_WORKER_VERSION;
  const marker = process.env.WINDOW_MARKER;
  const output = process.env.GITHUB_OUTPUT;
  if (!key || !/^emdash_enc_v1_[A-Za-z0-9_-]{43}$/.test(key))
    throw new Error("A single valid replacement key is required.");
  if (
    !expected ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(expected) ||
    !marker ||
    !output
  )
    throw new Error(
      "Pin the full current Worker version and the release window marker.",
    );
  await waitForHealth(resources, false);
  await verifyEmptyMedia(resources);
  await requireNoEncryptedSettings(resources);
  if ((await workerVersion(resources)) !== expected)
    throw new Error(
      "The active production Worker changed before the write pause.",
    );
  // Mark the attempt before the API call so a lost response still triggers cleanup.
  await writeFile(marker, "attempted\n", { flag: "wx", mode: 0o600 });
  await putSecret(resources, "SITE_READ_ONLY", "1");
  const paused = await waitForNewVersion(resources, expected);
  await waitForHealth(resources, true);
  await requireNoEncryptedSettings(resources);
  if ((await workerVersion(resources)) !== paused)
    throw new Error("The paused Worker changed before the escrow update.");
  const version = await applyEscrow(resources, key, paused);
  await waitForHealth(resources, true);
  if ((await workerVersion(resources)) !== version)
    throw new Error("The paused Worker changed before the backup.");
  await appendFile(output, `worker_version=${version}\n`);
  console.log("Read-only Worker verified; the replacement key was accepted.");
} else {
  throw new Error("Choose start or resume.");
}
