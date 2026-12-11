import { cfApi, type Resources } from "./cloudflare";

export function requireEmptyMedia(response: unknown): void {
  const data = response as {
    success?: unknown;
    result?: unknown;
    result_info?: {
      cursor?: unknown;
      is_truncated?: unknown;
      delimited?: unknown;
    };
  } | null;
  const page = data?.result_info;
  if (
    data?.success !== true ||
    !Array.isArray(data.result) ||
    data.result.length !== 0 ||
    (page?.is_truncated !== undefined && page.is_truncated !== false) ||
    (page?.cursor !== undefined &&
      page.cursor !== null &&
      page.cursor !== "") ||
    (page?.delimited !== undefined &&
      (!Array.isArray(page.delimited) || page.delimited.length !== 0))
  )
    throw new Error(
      "R2 was not verified empty. Use the full S3-compatible media backup with read-only credentials.",
    );
}

export async function verifyEmptyMedia(resources: Resources): Promise<void> {
  const endpoint = new URL(
    `https://api.cloudflare.com/client/v4/accounts/${resources.accountId}/r2/buckets/${encodeURIComponent(resources.mediaBucket)}/objects?per_page=1`,
  );
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("Missing Cloudflare API credential.");
  const response = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });
  if (!response.ok)
    throw new Error(
      `The Cloudflare credential could not list the pinned media bucket (HTTP ${response.status}).`,
    );
  requireEmptyMedia(await response.json());
}

export function requireServingVersion(
  result: unknown,
  expectedVersion: string,
): void {
  const data = result as {
    deployments?: {
      versions?: { version_id?: string; percentage?: number }[];
    }[];
  } | null;
  const versions = data?.deployments?.[0]?.versions;
  if (
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(expectedVersion) ||
    versions?.length !== 1 ||
    versions[0].version_id !== expectedVersion ||
    versions[0].percentage !== 100
  )
    throw new Error(
      "The expected Worker version is not serving 100% of traffic.",
    );
}

export async function verifyServingVersion(
  resources: Resources,
  expectedVersion: string,
): Promise<void> {
  const result = await cfApi<unknown>(
    resources.accountId,
    `/workers/scripts/${resources.worker}/deployments`,
  );
  requireServingVersion(result, expectedVersion);
}

export async function readOnlyHealth(resources: Resources): Promise<string> {
  const { subdomain } = await cfApi<{ subdomain: string }>(
    resources.accountId,
    "/workers/subdomain",
  );
  const url = `https://${resources.worker}.${subdomain}.workers.dev/health.json`;
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });
  const health = (await response.json()) as { readOnly?: boolean };
  if (!response.ok || health.readOnly !== true)
    throw new Error(
      "The Worker must be read-only before and after the snapshot.",
    );
  return url;
}
