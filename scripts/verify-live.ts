import assert from "node:assert/strict";
import { cfApi, type Resources } from "./cloudflare";

export async function verifyLive(
  resources: Resources,
  expectReadOnly = false,
  dependencies = { fetch, cfApi },
) {
  const origin = resources.siteUrl;
  for (const path of ["/", "/writing"]) {
    const response = await dependencies.fetch(`${origin}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    });
    assert.equal(response.status, 200, `Live ${path} failed`);
    await response.body?.cancel();
  }
  const response = await dependencies.fetch(`${origin}/health.json`, {
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(response.status, 200);
  const health = (await response.json()) as {
    application: string;
    environment: string;
    readOnly: boolean;
  };
  assert.equal(health.application, "emdash@1.5.0");
  assert.equal(health.environment, "production");
  assert.equal(health.readOnly, expectReadOnly);
  // During a migration window writes are intentionally rejected before CAPTCHA.
  if (expectReadOnly) {
    console.log("New production Worker routes and read-only health verified.");
    return;
  }

  const query = async (sql: string, params: string[] = []) =>
    (
      await dependencies.cfApi<{ results: Record<string, unknown>[] }[]>(
        resources.accountId,
        `/d1/database/${resources.databaseId}/query`,
        "POST",
        { sql, params },
      )
    ).flatMap((item) => item.results);
  const posts = await query(
    "SELECT id, published_at FROM ec_posts WHERE status = 'published' AND deleted_at IS NULL ORDER BY published_at DESC, id",
  );
  if (!posts.length) {
    console.log(
      "Live pages/health verified; no published post available for comment rejection check.",
    );
    return;
  }
  // Native EmDash checks the collection’s age cutoff before Turnstile. Select
  // an open post without changing the owner’s settings or publishing content.
  const [collection] = await query(
    "SELECT comments_enabled, comments_closed_after_days FROM _emdash_collections WHERE slug = 'posts'",
  );
  assert.equal(collection?.comments_enabled, 1, "Posts comments are disabled");
  const closeAfterDays = collection?.comments_closed_after_days;
  assert(
    typeof closeAfterDays === "number" &&
      Number.isInteger(closeAfterDays) &&
      closeAfterDays >= 0,
    "Missing or invalid posts comment closure policy",
  );
  const now = new Date();
  const openPost = posts.find(({ published_at }) => {
    if (closeAfterDays === 0 || !published_at) return true;
    const closesAt = new Date(String(published_at));
    assert(!Number.isNaN(closesAt.getTime()), "Invalid publication date");
    closesAt.setUTCDate(closesAt.getUTCDate() + closeAfterDays);
    return now <= closesAt;
  });
  const post = openPost ?? posts[0];
  assert(post, "No published post available");
  const expectedCode = openPost ? "TURNSTILE_FAILED" : "COMMENTS_CLOSED";
  // A deliberately absent parent prevents persistence even if CAPTCHA rejection
  // regresses. Never solve CAPTCHA or submit a valid comment during deployment.
  const parentId = "deployment-probe-nonexistent-parent-1903";
  assert.equal(
    (await query("SELECT id FROM _emdash_comments WHERE id = ?", [parentId]))
      .length,
    0,
  );
  for (const token of [undefined, "deployment-probe-invalid-token"]) {
    const rejected = await dependencies.fetch(
      `${origin}/_emdash/api/comments/posts/${post.id}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          "X-EmDash-Request": "1",
        },
        body: JSON.stringify({
          authorName: "Deployment verification",
          authorEmail: "deployment-probe@example.invalid",
          body: "Rejected security probe",
          parentId,
          turnstileToken: token,
        }),
        signal: AbortSignal.timeout(30000),
      },
    );
    assert.equal(
      rejected.status,
      403,
      "Live comment submission must reject the security probe",
    );
    const body = (await rejected.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, expectedCode);
  }
  assert.equal(
    (
      await query("SELECT id FROM _emdash_comments WHERE parent_id = ?", [
        parentId,
      ])
    ).length,
    0,
  );
  if (openPost) {
    console.log(
      "Live production pages, EmDash version, writable health and missing/invalid comment-token rejection verified; no comment created.",
    );
  } else {
    console.log(
      "Live production pages, EmDash version, writable health and configured comment closure verified; no comment created. No post accepts comments, so live Turnstile rejection was not exercised. The compiled production comment regression verifies the challenge separately.",
    );
  }
}
