import { test } from "bun:test";
import assert from "node:assert/strict";
import type { cfApi, Resources } from "../scripts/cloudflare";
import { verifyLive } from "../scripts/verify-live";

const resources: Resources = {
  accountId: "test-account",
  worker: "test-worker",
  databaseId: "test-db",
  databaseName: "test-db",
  mediaBucket: "test-media",
  sessionNamespaceId: "test-kv",
  siteUrl: "https://example.invalid",
  targetFingerprint: "test-fingerprint",
};
const daysAgo = (days: number) =>
  new Date(Date.now() - days * 86400000).toISOString();

function fixture(
  posts: { id: string; published_at: string | null }[],
  closeAfterDays: number,
  errorCode = "TURNSTILE_FAILED",
  persisted = false,
  readOnly = false,
) {
  const submissions: { id: string; token?: string; parentId: string }[] = [];
  const queries: string[] = [];
  const request = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    if (url.pathname === "/health.json")
      return Response.json({
        application: "emdash@1.5.0",
        environment: "production",
        readOnly,
      });
    if (init?.method === "POST") {
      const parsed = JSON.parse(String(init.body));
      submissions.push({
        id: url.pathname.split("/").at(-1) || "",
        token: parsed.turnstileToken,
        parentId: parsed.parentId,
      });
      return Response.json({ error: { code: errorCode } }, { status: 403 });
    }
    return new Response("ok");
  }) as typeof fetch;
  const api: typeof cfApi = async <T>(
    _accountId: string,
    _path: string,
    _method?: string,
    body?: unknown,
  ): Promise<T> => {
    const { sql } = body as { sql: string };
    queries.push(sql);
    assert(sql.startsWith("SELECT"));
    let results: unknown[];
    if (sql.includes("FROM ec_posts")) {
      assert(sql.includes("ORDER BY published_at DESC, id"));
      results = posts;
    } else if (sql.includes("FROM _emdash_collections")) {
      results = [
        {
          comments_enabled: 1,
          comments_closed_after_days: closeAfterDays,
        },
      ];
    } else if (sql.includes("WHERE parent_id")) {
      results = persisted ? [{ id: "unexpected-comment" }] : [];
    } else if (sql.includes("FROM _emdash_comments")) {
      results = [];
    } else {
      throw new Error(`Unexpected query: ${sql}`);
    }
    return [{ results }] as unknown as T;
  };
  return {
    dependencies: { fetch: request, cfApi: api },
    submissions,
    queries,
  };
}

test("live verifier keeps exact missing and invalid Turnstile rejection on an open post", async () => {
  const f = fixture(
    [
      { id: "closed", published_at: daysAgo(91) },
      { id: "open", published_at: daysAgo(3) },
    ],
    90,
  );
  await verifyLive(resources, false, f.dependencies);
  assert.deepEqual(
    f.submissions.map(({ id, token }) => [id, token]),
    [
      ["open", undefined],
      ["open", "deployment-probe-invalid-token"],
    ],
  );
  assert(f.submissions.every(({ parentId }) => parentId));
  assert(f.queries.some((sql) => sql.includes("WHERE parent_id")));
});

test("live verifier checks exact closed policy when no eligible post exists", async () => {
  const f = fixture(
    [{ id: "closed", published_at: daysAgo(91) }],
    90,
    "COMMENTS_CLOSED",
  );
  await verifyLive(resources, false, f.dependencies);
  assert.equal(f.submissions.length, 2);
  assert(f.submissions.every(({ id }) => id === "closed"));
  assert(f.queries.some((sql) => sql.includes("WHERE parent_id")));
});

test("a closed response cannot substitute for Turnstile on an open post", async () => {
  const f = fixture(
    [{ id: "open", published_at: daysAgo(3) }],
    90,
    "COMMENTS_CLOSED",
  );
  await assert.rejects(verifyLive(resources, false, f.dependencies));
});

test("an unexpected response cannot substitute for exact closed policy", async () => {
  const f = fixture([{ id: "closed", published_at: daysAgo(91) }], 90);
  await assert.rejects(verifyLive(resources, false, f.dependencies));
});

test("closure disabled keeps even an aged post eligible for Turnstile", async () => {
  const f = fixture([{ id: "aged", published_at: daysAgo(300) }], 0);
  await verifyLive(resources, false, f.dependencies);
  assert.equal(f.submissions.length, 2);
});

test("either verification branch fails if a probe persisted", async () => {
  for (const [days, errorCode] of [
    [3, "TURNSTILE_FAILED"],
    [91, "COMMENTS_CLOSED"],
  ] as const) {
    const f = fixture(
      [{ id: "post", published_at: daysAgo(days) }],
      90,
      errorCode,
      true,
    );
    await assert.rejects(verifyLive(resources, false, f.dependencies));
  }
});

test("read-only migration does not run comment probes", async () => {
  const f = fixture([], 90, "TURNSTILE_FAILED", false, true);
  await verifyLive(resources, true, f.dependencies);
  assert.equal(f.submissions.length, 0);
  assert.equal(f.queries.length, 0);
});
