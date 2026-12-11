import { verifyEmptyMedia } from "./backup-preflight";
import { cfApi, loadResources } from "./cloudflare";

// This deliberately works while the site is writable and exports no user data.
const resources = await loadResources("production");
try {
  const active = await cfApi<{
    deployments?: { versions?: { version_id: string; percentage: number }[] }[];
  }>(resources.accountId, `/workers/scripts/${resources.worker}/deployments`);
  const versions = active.deployments?.[0]?.versions;
  if (
    versions?.length !== 1 ||
    versions[0].percentage !== 100 ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
      versions[0].version_id,
    )
  )
    throw new Error("No single serving version.");
  console.log(`Serving Worker version: ${versions[0].version_id}`);
} catch {
  throw new Error(
    "The existing credential could not identify a single active Worker version.",
  );
}
try {
  await cfApi(
    resources.accountId,
    `/d1/database/${resources.databaseId}/query`,
    "POST",
    { sql: "SELECT 1" },
  );
} catch {
  throw new Error(
    "The existing credential cannot query the pinned D1 database.",
  );
}
await verifyEmptyMedia(resources);
console.log(
  "Existing Cloudflare credential can read the Worker, D1 and empty R2 bucket.",
);
