import { verifyEmptyMedia } from "./backup-preflight";
import { cfApi, loadResources } from "./cloudflare";

// This deliberately works while the site is writable and exports no user data.
const resources = await loadResources("production");
try {
  await cfApi(
    resources.accountId,
    `/workers/scripts/${resources.worker}/deployments`,
  );
} catch {
  throw new Error("The existing credential cannot read Worker deployments.");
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
