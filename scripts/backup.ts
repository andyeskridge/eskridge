import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  readOnlyHealth,
  verifyEmptyMedia,
  verifyServingVersion,
} from "./backup-preflight";
import { cfApi, environment, loadResources, run } from "./cloudflare";
import { snapshotD1 } from "./d1-snapshot";

const target = environment(process.argv[2]);
const resources = await loadResources(target);
const source = resolve(process.env.BACKUP_SOURCE_DIRECTORY || ".");
const release = JSON.parse(
  await readFile(resolve(source, `deployment/release-${target}.json`), "utf8"),
) as { commit: string };
const git = (args: string[], capture = false) =>
  run(["git", "-C", source, ...args], {}, capture);
const sourceCommit = (await git(["rev-parse", "HEAD"], true)).trim();
if (
  sourceCommit !== release.commit ||
  (await git(["status", "--porcelain", "--untracked-files=no"], true)).trim()
)
  throw new Error(
    "Take the backup from the clean matching deployed application commit, before preparing an upgrade.",
  );
const sourceResources = JSON.parse(
  await readFile(resolve(source, "deployment/resources.json"), "utf8"),
)[target];
for (const field of [
  "accountId",
  "worker",
  "databaseId",
  "mediaBucket",
  "sessionNamespaceId",
  "targetFingerprint",
] as const)
  if (sourceResources?.[field] !== resources[field])
    throw new Error(
      "Deployed checkout resource identities do not match the backup target.",
    );
const keyFile = process.env.ENCRYPTION_KEY_FILE;
if (!keyFile || process.env.KEY_ESCROW_VERIFIED !== "1")
  throw new Error(
    "A verified matching encryption-key escrow file is required.",
  );
if (!(await readFile(keyFile, "utf8")).trim())
  throw new Error("Encryption-key escrow is empty.");
const accessKeyId = process.env.R2_ACCESS_KEY_ID;
const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
const verifyEmpty = process.env.BACKUP_VERIFY_EMPTY_R2 === "1";
const expectedVersion = process.env.BACKUP_WORKER_VERSION;
if (verifyEmpty && (accessKeyId || secretAccessKey))
  throw new Error(
    "Choose either full S3 backup or the empty-bucket verification mode.",
  );
if (!verifyEmpty && (!accessKeyId || !secretAccessKey))
  throw new Error("Set both R2 S3 credentials for a full media backup.");
if (process.env.BACKUP_SOURCE_DIRECTORY && !expectedVersion)
  throw new Error(
    "Pin the serving Worker version for a separate source checkout.",
  );
await readOnlyHealth(resources);
if (expectedVersion) await verifyServingVersion(resources, expectedVersion);
if (verifyEmpty) await verifyEmptyMedia(resources);
const destination = resolve(
  process.env.BACKUP_DIRECTORY ||
    `.recovery/${target}-${new Date().toISOString().replaceAll(":", "-")}`,
);
await mkdir(`${destination}/media`, { recursive: true });
const manifest = {
  ...resources,
  createdAt: new Date().toISOString(),
  appCommit: sourceCommit,
  ...(expectedVersion ? { workerVersion: expectedVersion } : {}),
  lockSha256: createHash("sha256")
    .update(await readFile(resolve(source, "bun.lock")))
    .digest("hex"),
  complete: false,
  keyEscrowVerified: false,
  sqlSha256: "",
  media: [] as {
    key: string;
    file: string;
    sha256: string;
    contentType?: string;
    cacheControl?: string;
    metadata?: Record<string, string>;
  }[],
};
await snapshotD1(`${destination}/database.sql`, async (sql) => {
  const result = await cfApi<{ results: Record<string, unknown>[] }[]>(
    resources.accountId,
    `/d1/database/${resources.databaseId}/query`,
    "POST",
    { sql },
  );
  return result.flatMap((item) => item.results);
});
manifest.sqlSha256 = createHash("sha256")
  .update(await readFile(`${destination}/database.sql`))
  .digest("hex");
if (accessKeyId && secretAccessKey) {
  const client = new S3Client({
    region: "auto",
    endpoint: `https://${resources.accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
  });
  let continuation: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({
        Bucket: resources.mediaBucket,
        ContinuationToken: continuation,
      }),
    );
    for (const item of page.Contents ?? []) {
      if (!item.Key) continue;
      const object = await client.send(
        new GetObjectCommand({ Bucket: resources.mediaBucket, Key: item.Key }),
      );
      if (!object.Body) throw new Error("R2 returned an empty object stream.");
      const bytes = await object.Body.transformToByteArray();
      const file = `${createHash("sha256").update(item.Key).digest("hex")}.bin`;
      await writeFile(`${destination}/media/${file}`, bytes);
      manifest.media.push({
        key: item.Key,
        file,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        contentType: object.ContentType,
        cacheControl: object.CacheControl,
        metadata: object.Metadata,
      });
    }
    continuation = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuation);
}
await copyFile(keyFile, `${destination}/encryption-key.secret`);
await copyFile(resolve(source, "bun.lock"), `${destination}/bun.lock`);
await copyFile(
  resolve(source, "wrangler.jsonc"),
  `${destination}/wrangler.jsonc`,
);
await copyFile(
  resolve(source, ".emdash/migrations.json"),
  `${destination}/migrations.json`,
);
await git([
  "archive",
  "--format=tar",
  `--output=${destination}/application.tar`,
  sourceCommit,
]);
if (verifyEmpty) await verifyEmptyMedia(resources);
if (expectedVersion) await verifyServingVersion(resources, expectedVersion);
await readOnlyHealth(resources);
manifest.keyEscrowVerified = true;
manifest.complete = true;
await writeFile(
  `${destination}/manifest.json`,
  JSON.stringify(manifest, null, 2),
);
console.log(
  `Backup complete: ${destination}/manifest.json. Transfer this private snapshot to encrypted off-machine storage and test restoration before changing schemas.`,
);
