import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { CHECK_NAME } from "../src/enforcement/checks";
import { makeFixture, pullRequestPayload, signedBody, makeKeyPem, WEBHOOK_SECRET } from "./helpers";

// Dependabot (and other bot) PRs: bot authors never enter the committer
// set, so the verdict is always pass — the check must not load the whole
// cla-data snapshot (one tree listing + a blob read per record, all on
// the estate's single data installation token) to say so. The 2026-12-31
// rate-limit exhaustion: a dependabot burst burned the shared hourly
// quota, and every sign-in callback's snapshot read then failed with 403.

const ENV = (pem: string) => ({
  OIDC_CLIENT_SECRET: "op-secret",
  GITHUB_APP_CLIENT_ID: "Iv1.client",
  GITHUB_APP_CLIENT_SECRET: "gh-secret",
  GITHUB_APP_ID: "1",
  APP_PRIVATE_KEY: pem,
  WEBHOOK_SECRET,
});

describe("bot-only pull requests: check passes without reading the record snapshot", () => {
  it("dependabot-only PR -> success check, zero cla-data reads", async () => {
    const pem = await makeKeyPem();
    const fx = makeFixture();
    fx.routes.set("/repos/rnpgp/rnp/pulls/1/commits", () =>
      new Response(
        JSON.stringify([{ sha: "d1", author: { login: "dependabot[bot]", type: "Bot" }, commit: { author: { email: "49699333+dependabot[bot]@users.noreply.github.com" } } }]),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const app = createApp(ENV(pem), { fetcher: fx.fetcher });
    const { body, headers } = await signedBody(WEBHOOK_SECRET, pullRequestPayload());
    const res = await app.request("/api/github/webhook", { method: "POST", body, headers });
    expect(res.status).toBe(200);

    const check = fx.calls.find((c) => c.method === "POST" && c.url.endsWith("/repos/rnpgp/rnp/check-runs"));
    expect(check).toBeDefined();
    expect(check!.body).toMatchObject({ name: CHECK_NAME, head_sha: "abc123", conclusion: "success" });
    expect(fx.calls.some((c) => c.url.includes("/cla-data/"))).toBe(false);
  });

  it("a PR with a human committer still reads the snapshot", async () => {
    const pem = await makeKeyPem();
    const fx = makeFixture(); // its default commits include a human (tj-91)
    const app = createApp(ENV(pem), { fetcher: fx.fetcher });
    const { body, headers } = await signedBody(WEBHOOK_SECRET, pullRequestPayload());
    const res = await app.request("/api/github/webhook", { method: "POST", body, headers });
    expect(res.status).toBe(200);
    expect(fx.calls.some((c) => c.url.includes("/cla-data/git/trees/HEAD"))).toBe(true);
  });

  it("bot-only default-branch push -> success check, zero cla-data reads", async () => {
    const pem = await makeKeyPem();
    const fx = makeFixture();
    fx.routes.set("/repos/rnpgp/rnp/compare/oldsha...merge123", () =>
      new Response(
        JSON.stringify({
          total_commits: 1,
          commits: [{ sha: "m1", author: { login: "dependabot[bot]", type: "Bot" }, commit: { author: { email: "bot@x.example" } } }],
          files: [{ additions: 5, deletions: 1 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const app = createApp(ENV(pem), { fetcher: fx.fetcher });
    const payload = {
      action: "requested",
      installation: { id: 42 },
      repository: { full_name: "rnpgp/rnp", default_branch: "main" },
      check_suite: { head_branch: "main", head_sha: "merge123", before: "oldsha", pull_requests: [] },
    };
    const { body, headers } = await signedBody(WEBHOOK_SECRET, payload, "check_suite");
    const res = await app.request("/api/github/webhook", { method: "POST", body, headers });
    expect(res.status).toBe(200);
    const check = fx.calls.find((c) => c.method === "POST" && c.url.endsWith("/repos/rnpgp/rnp/check-runs"));
    expect(check!.body).toMatchObject({ name: CHECK_NAME, conclusion: "success" });
    expect(fx.calls.some((c) => c.url.includes("/cla-data/"))).toBe(false);
  });
});
