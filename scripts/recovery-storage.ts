import { createHash } from "node:crypto";
import { cfApi, loadResources } from "./cloudflare";

const recoveryBucket = "eskridge-emdash-private-recovery";
const resources = await loadResources("production");
if (resources.mediaBucket === recoveryBucket)
  throw new Error("The recovery bucket must be separate from live media.");
const base = `/r2/buckets/${recoveryBucket}`;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) throw new Error("Missing Cloudflare API credential.");

async function request(
  path: string,
  method: "GET" | "PUT" | "DELETE",
  body?: Blob,
) {
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  if (body) headers.set("Content-Type", "application/octet-stream");
  return fetch(
    `https://api.cloudflare.com/client/v4/accounts/${resources.accountId}${path}`,
    {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(45_000),
      redirect: "error",
    },
  );
}

async function verifyPrivate() {
  const managed = await cfApi<{ enabled?: boolean }>(
    resources.accountId,
    `${base}/domains/managed`,
  );
  const custom = await cfApi<{ domains?: unknown[] }>(
    resources.accountId,
    `${base}/domains/custom`,
  );
  if (
    managed.enabled !== false ||
    !Array.isArray(custom.domains) ||
    custom.domains.length !== 0
  )
    throw new Error(
      "Recovery bucket privacy was not verified; no archive uploaded.",
    );
}

const action = process.argv[2];
const run = process.env.GITHUB_RUN_ID;
const attempt = process.env.GITHUB_RUN_ATTEMPT;
if (
  process.env.GITHUB_REF !== "refs/heads/main" ||
  !run?.match(/^\d+$/) ||
  !attempt?.match(/^\d+$/)
)
  throw new Error("Use the protected main backup workflow.");
if (action === "prepare") {
  const bucket = await request(base, "GET");
  if (bucket.status === 404) {
    await cfApi(resources.accountId, "/r2/buckets", "POST", {
      name: recoveryBucket,
      storageClass: "Standard",
    });
  } else if (!bucket.ok) {
    throw new Error(
      `Cannot verify the recovery bucket (HTTP ${bucket.status}).`,
    );
  }
  await verifyPrivate();
  const probe = `${base}/objects/access-probe-${run}-${attempt}`;
  const message = "Escrow storage access check; no site or credential data.";
  const result = await request(probe, "PUT", new Blob([message]));
  if (!result.ok)
    throw new Error(
      `The existing credential cannot write the private bucket (HTTP ${result.status}).`,
    );
  const downloaded = await request(probe, "GET");
  const matched = downloaded.ok && (await downloaded.text()) === message;
  const removed = await request(probe, "DELETE");
  if (!matched || !removed.ok)
    throw new Error(
      "The private bucket write/read/delete probe did not complete.",
    );
  console.log("Private recovery bucket and write/read/delete access verified.");
} else if (action === "store") {
  const archive = Bun.file(process.argv[3]);
  if (
    !(await archive.exists()) ||
    archive.size < 40 ||
    archive.size > 64 * 1024 * 1024
  )
    throw new Error(
      "Encrypted archive missing or outside the one-time recovery size limit.",
    );
  const header = await archive.slice(0, 24).text();
  if (!header.startsWith("age-encryption.org/v1\n"))
    throw new Error("Refused to upload a non-age archive.");
  await verifyPrivate();
  const name = `emdash-production-${run}-${attempt}.tar.gz.age`;
  const path = `${base}/objects/${name}`;
  const response = await request(path, "PUT", archive);
  if (!response.ok)
    throw new Error(`Private archive upload failed (HTTP ${response.status}).`);
  const copy = await request(path, "GET");
  if (!copy.ok) throw new Error("Could not read the private archive back.");
  const hash = (data: ArrayBuffer) =>
    createHash("sha256").update(new Uint8Array(data)).digest("hex");
  if (hash(await archive.arrayBuffer()) !== hash(await copy.arrayBuffer()))
    throw new Error(
      "The private archive checksum did not match; release aborted.",
    );
  console.log(
    `Encrypted archive stored and verified: ${recoveryBucket}/${name}`,
  );
} else {
  throw new Error("Choose prepare or store.");
}
