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

async function pauseWithEscrow(resources: Resources, key: string) {
  try {
    const secrets = await cfApi<
      Record<string, { name?: string; type?: string }>
    >(
      resources.accountId,
      `/workers/scripts/${resources.worker}/secrets-bulk`,
      "PATCH",
      {
        secrets: {
          SITE_READ_ONLY: {
            name: "SITE_READ_ONLY",
            type: "secret_text",
            text: "1",
          },
          EMDASH_ENCRYPTION_KEY: {
            name: "EMDASH_ENCRYPTION_KEY",
            type: "secret_text",
            text: key,
          },
        },
      },
    );
    return (
      secrets?.SITE_READ_ONLY?.type === "secret_text" &&
      secrets?.EMDASH_ENCRYPTION_KEY?.type === "secret_text"
    );
  } catch {
    // Do not let an API error echo a submitted credential into CI logs.
    throw new Error(
      "Cloudflare did not confirm the atomic pause and escrow update.",
    );
  }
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
  // Apply both bindings in a single version, even when the escrow key is
  // unchanged. An identical, separate key write may not create a version.
  if (!(await pauseWithEscrow(resources, key)))
    throw new Error("Cloudflare did not confirm both secret bindings.");
  const version = await waitForNewVersion(resources, expected);
  await waitForHealth(resources, true);
  await requireNoEncryptedSettings(resources);
  if ((await workerVersion(resources)) !== version)
    throw new Error("The paused Worker changed before the backup.");
  await appendFile(output, `worker_version=${version}\n`);
  console.log("Read-only Worker verified; the replacement key was accepted.");
} else {
  throw new Error("Choose start or resume.");
}
