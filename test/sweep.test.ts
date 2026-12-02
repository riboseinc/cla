import { describe, expect, it, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { drainSweepStep, enqueueSweepFor } from "../src/enforcement/sweep";
import { makeFixture, makeKeyPem, WEBHOOK_SECRET, hmacHex, signedBody, pullRequestPayload, type Fixture } from "./helpers";
import { CHECK_NAME } from "../src/enforcement/checks";
import type { FetchLike } from "../src/github/api";

/**
 * The write-back sweep (issue #59): a record append queues the login;
 * a bounded drain step re-evaluates the login's open PRs across
 * installations, persists a cursor when the budget runs out, and
 * completes the queue entry when done. Idempotent; safe to retry.
 */

const memoryD1 = () => {
  const rows = new Map<string, { login: string; queued_at: string; attempts: number; cursor: string | null }>();
  return {
    rows,
    prepare(sql: string) {
      return {
        bind: (...v: unknown[]) => ({
          run: async () => {
            if (sql.startsWith("INSERT INTO sweep_queue")) rows.set(v[0] as string, { login: v[0] as string, queued_at: v[1] as string, attempts: 0, cursor: null });
            if (sql.startsWith("UPDATE sweep_queue")) {
              const r = rows.get(v[2] as string);
              if (r) {
                r.attempts = v[0] as number;
                r.cursor = v[1] as string | null;
              }
            }
            if (sql.startsWith("DELETE FROM sweep_queue")) rows.delete(v[0] as string);
          },
          all: async () => ({ results: [] }),
          first: async <T>() => {
            const oldest = [...rows.values()].sort((a, b) => a.queued_at.localeCompare(b.queued_at))[0];
            return (oldest ? { login: oldest.login, attempts: oldest.attempts, cursor: oldest.cursor } : null) as T | null;
          },
        }),
      };
    },
  };
};

let pem: string;
let fx: Fixture;
const envOf = (db: unknown) => ({ GITHUB_APP_ID: "1", APP_PRIVATE_KEY: pem, WEBHOOK_SECRET, OIDC_CLIENT_SECRET: "op-secret", DB: db as never });

beforeEach(async () => {
  pem = await makeKeyPem();
  fx = makeFixture();
});

const deliverWebhook = async (payload: Record<string, unknown>) => {
  const { body, headers } = await signedBody(WEBHOOK_SECRET, payload);
  return createApp(envOf(null)).request("/api/github/webhook", { method: "POST", body, headers });
};

describe("the sweep queue (issue #59)", () => {
  it("a signing enqueues the signer; the drain re-evaluates that login's open PRs and completes the entry", async () => {
    const db = memoryD1();
    // the portal sign (a real app with the DB)
    const app = createApp({ ...envOf(db), OIDC_CLIENT_SECRET: "op-secret", GITHUB_APP_CLIENT_ID: "Iv1.client", GITHUB_APP_CLIENT_SECRET: "gh-secret" } as never, { fetcher: fx.fetcher });
    const { makeSessionCookie, SESSION_COOKIE, newCsrfToken, CSRF_COOKIE } = await import("../src/portal/session");
    const session = await makeSessionCookie("op-secret", { sub: "sub-1", login: "stranger", githubId: 5, email: "s@x.example", emailVerified: true }, Date.now());
    const csrf = newCsrfToken();
    await app.request("/icla/sign", {
      method: "POST",
      headers: { cookie: `${SESSION_COOKIE}=${session}; ${CSRF_COOKIE}=${csrf}` },
      body: new URLSearchParams({ terms: "on", past: "yes", csrf, name: "Stranger Person", email: "s@x.example" }),
    });
    expect(db.rows.has("stranger")).toBe(true);

    // two open PRs for the login, across TWO installations
    fx.routes.set("/app/installations", () => Response.json({ installations: [{ id: 42, account: { login: "rnpgp" } }, { id: 7, account: { login: "metanorma" } }] }, { status: 200 }));
    fx.routes.set("/app/installations/42/access_tokens", () => Response.json({ token: "ghs_42" }, { status: 201 }));
    fx.routes.set("/app/installations/7/access_tokens", () => Response.json({ token: "ghs_7" }, { status: 201 }));
    // the Search API returns nothing on installation tokens: the walk is
    // per repository instead.
    fx.routes.set("/installation/repositories", (() => {
      let call = 0;
      return () => {
        call++;
        return Response.json(
          { repositories: call === 1 ? [{ full_name: "rnpgp/rnp" }] : [{ full_name: "metanorma/isodoc" }] },
          { status: 200 },
        );
      };
    })());
    fx.routes.set("/repos/rnpgp/rnp/pulls", () =>
      Response.json([{ number: 1, user: { login: "stranger" } }], { status: 200 }),
    );
    fx.routes.set("/repos/metanorma/isodoc/pulls", () =>
      Response.json([{ number: 9, user: { login: "stranger" } }], { status: 200 }),
    );
    fx.routes.set("/repos/metanorma/isodoc/pulls/9", () => Response.json({ head: { sha: "sha-9" }, changed_files: 5, additions: 40, deletions: 10 }, { status: 200 }));
    fx.routes.set("/repos/metanorma/isodoc/pulls/9/commits", () =>
      Response.json([{ author: { login: "stranger", type: "User" }, commit: { author: { email: "s@x.example" } } }], { status: 200 }),
    );

    const out = (await drainSweepStep(envOf(db), fx.fetcher)) as { drained?: string; evaluated?: string[]; done?: boolean };
    expect(out.drained).toBe("stranger");
    expect(out.done).toBe(true);
    expect(out.evaluated?.some((e) => e.startsWith("rnpgp/rnp#1"))).toBe(true);
    expect(out.evaluated?.some((e) => e.startsWith("metanorma/isodoc#9"))).toBe(true);
    expect(db.rows.size).toBe(0);
    // both PRs got fresh check runs
    expect(fx.calls.some((c) => c.method === "POST" && c.url.endsWith("/repos/rnpgp/rnp/check-runs"))).toBe(true);
    expect(fx.calls.some((c) => c.method === "POST" && c.url.endsWith("/repos/metanorma/isodoc/check-runs"))).toBe(true);
  });

  it("an empty queue drains as done", async () => {
    const db = memoryD1();
    const out = (await drainSweepStep(envOf(db), fx.fetcher)) as { done?: boolean };
    expect(out.done).toBe(true);
  });

  it("the ops route sweeps one bounded step (auth-gated, audited)", async () => {
    const db = memoryD1();
    db.prepare("INSERT INTO sweep_queue (login, queued_at, attempts, cursor) VALUES (?, ?, 0, NULL)").bind("stranger", new Date().toISOString()).run();
    fx.routes.set("/app/installations", () => Response.json({ installations: [] }, { status: 200 }));
    const app = createApp({ ...envOf(db), OPS_TOKEN: "ops-tok" } as never, { fetcher: fx.fetcher });
    const naked = await app.request("/admin/sweep", { method: "POST" });
    expect(naked.status).toBe(403);
    const ok = await app.request("/admin/sweep", { method: "POST", headers: { authorization: "Bearer ops-tok" } });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Record<string, unknown>)["drained"]).toBe("stranger");
  });
});

// ---- issue #148: the missing-check backfill ----

import { backfillMissingChecks, BACKFILL_BATCH } from "../src/enforcement/sweep";
import { upsertOpenPr, markOpenPrEvaluated, openPrsNeedingCheck } from "../src/store/db";

describe("missing-check backfill (issue #148)", () => {
  /** A D1 that actually models open_prs, so the bookkeeping roundtrip
   *  and the needing-check query are exercised for real. */
  function openPrsDb() {
    const prs = new Map<string, { repo: string; pr: number; login: string; installation_id: number; head_sha: string | null; evaluated_sha: string | null }>();
    return {
      prs,
      prepare(sql: string) {
        return {
          bind: (...v: unknown[]) => ({
            run: async () => {
              if (sql.startsWith("INSERT INTO open_prs")) {
                prs.set(`${v[0]}#${v[1]}`, { repo: v[0] as string, pr: v[1] as number, login: v[2] as string, installation_id: v[3] as number, head_sha: v[4] as string | null, evaluated_sha: null });
              }
              if (sql.startsWith("UPDATE open_prs SET evaluated_sha")) {
                const row = prs.get(`${v[1]}#${v[2]}`);
                if (row) row.evaluated_sha = v[0] as string;
              }
            },
            all: async <T>() => {
              if (sql.includes("evaluated_sha IS NULL")) {
                const limit = v[0] as number;
                const results = [...prs.values()]
                  .filter((r) => r.head_sha !== null && r.evaluated_sha !== r.head_sha)
                  .slice(0, limit)
                  .map((r) => ({ repo: r.repo, pr: r.pr, installation_id: r.installation_id, head_sha: r.head_sha as string }));
                return { results: results as T[] };
              }
              return { results: [] as T[] };
            },
            first: async () => null,
          }),
        };
      },
    };
  }

  it("bookkeeping roundtrip: needing-check lists unevaluated heads and stops after marking", async () => {
    const db = openPrsDb();
    await upsertOpenPr(db as never, { repo: "metanorma/metanorma-iec", pr: 648, login: "someone", installationId: 42, headSha: "b33c02" });
    const pending = await openPrsNeedingCheck(db as never, 10);
    expect(pending).toEqual([{ repo: "metanorma/metanorma-iec", pr: 648, installation_id: 42, head_sha: "b33c02" }]);

    await markOpenPrEvaluated(db as never, "metanorma/metanorma-iec", 648, "b33c02");
    expect(await openPrsNeedingCheck(db as never, 10)).toEqual([]);

    // a re-push (new head sha) re-enters the work list; the old sha does not
    await upsertOpenPr(db as never, { repo: "metanorma/metanorma-iec", pr: 648, login: "someone", installationId: 42, headSha: "new-sha" });
    expect(await openPrsNeedingCheck(db as never, 10)).toEqual([{ repo: "metanorma/metanorma-iec", pr: 648, installation_id: 42, head_sha: "new-sha" }]);
  });

  it("backfills a head with no run, and only marks (never re-evaluates) a head that already reports", async () => {
    const db = openPrsDb();
    await upsertOpenPr(db as never, { repo: "metanorma/metanorma-iec", pr: 648, login: "someone", installationId: 42, headSha: "lost-sha" });
    await upsertOpenPr(db as never, { repo: "metanorma/metanorma", pr: 700, login: "covered", installationId: 42, headSha: "reported-sha" });

    const fx = makeFixture();
    fx.routes.set("/repos/metanorma/metanorma-iec/pulls/648", () =>
      Response.json({ head: { sha: "lost-sha" }, changed_files: 2, additions: 10, deletions: 1 }, { status: 200, headers: { "content-type": "application/json" } }),
    );
    fx.routes.set("/repos/metanorma/metanorma-iec/pulls/648/commits", () =>
      Response.json([{ sha: "l1", author: { login: "someone", type: "User" }, commit: { author: { email: "s@x.example" } } }], { status: 200, headers: { "content-type": "application/json" } }),
    );
    const calls: Array<{ method: string; url: string }> = [];
    const realFetcher = fx.fetcher;
    const fetcher: FetchLike = async (url, init) => {
      const u = new URL(url);
      calls.push({ method: init?.method ?? "GET", url: u.pathname });
      if (u.pathname.endsWith("/check-runs") && init?.method !== "POST" && u.searchParams.get("check_name")) {
        // metanorma/metanorma's head already reports; the lost one doesn't
        const reported = u.pathname.includes("/commits/reported-sha/");
        return new Response(JSON.stringify({ total_count: reported ? 1 : 0, check_runs: reported ? [{ name: CHECK_NAME, conclusion: "success" }] : [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return realFetcher(url, init);
    };
    const env = { OPS_TOKEN: "t", GITHUB_APP_ID: "1", APP_PRIVATE_KEY: pem, WEBHOOK_SECRET: "w", OIDC_CLIENT_SECRET: "op-secret", DB: db as unknown as D1Database };
    const r = await backfillMissingChecks(env as never, fetcher);

    expect(r.probed.sort()).toEqual(["metanorma/metanorma#700", "metanorma/metanorma-iec#648"]);
    expect(r.evaluated).toHaveLength(1);
    expect(r.evaluated[0]).toContain("metanorma/metanorma-iec#648");
    expect(r.marked).toEqual(["metanorma/metanorma#700"]);

    // the lost head got a real verdict run through the same kernel path
    const posted = fx.calls.filter((c) => c.method === "POST" && c.url.endsWith("/repos/metanorma/metanorma-iec/check-runs"));
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toMatchObject({ head_sha: "lost-sha", conclusion: expect.any(String) });
    // and the bookkeeping now considers both done
    expect(await openPrsNeedingCheck(db as never, 10)).toEqual([]);
    void calls;
  });

  it("batch is bounded", () => {
    expect(BACKFILL_BATCH).toBeLessThanOrEqual(10);
  });
});

// ---- the discovery walk (issue #148 recurrence): webhook-blind indexing ----

import { discoverOpenPrsStep } from "../src/enforcement/sweep";
import { getWalkCursor, saveWalkCursor } from "../src/store/db";

describe("discovery walk: enumerates open PRs without any webhook", () => {
  function walkDb() {
    const prs = new Map<string, { repo: string; pr: number; login: string; installation_id: number; head_sha: string | null; evaluated_sha: string | null }>();
    let cursorRow: string | null = null;
    return {
      prs,
      prepare(sql: string) {
        return {
          bind: (...v: unknown[]) => ({
            run: async () => {
              if (sql.startsWith("INSERT INTO open_prs")) {
                prs.set(`${v[0]}#${v[1]}`, { repo: v[0] as string, pr: v[1] as number, login: v[2] as string, installation_id: v[3] as number, head_sha: v[4] as string | null, evaluated_sha: null });
              }
              if (sql.startsWith("UPDATE open_prs SET evaluated_sha")) {
                const row = prs.get(`${v[1]}#${v[2]}`);
                if (row) row.evaluated_sha = v[0] as string;
              }
              if (sql.startsWith("INSERT INTO walk_cursor")) cursorRow = v[0] as string;
            },
            all: async <T>() => {
              if (sql.includes("evaluated_sha IS NULL")) {
                const results = [...prs.values()].filter((r) => r.head_sha !== null && r.evaluated_sha !== r.head_sha).slice(0, v[0] as number).map((r) => ({ repo: r.repo, pr: r.pr, installation_id: r.installation_id, head_sha: r.head_sha as string }));
                return { results: results as T[] };
              }
              return { results: [] as T[] };
            },
            first: async <T>() => (sql.includes("walk_cursor") ? ((cursorRow ? { cursor_json: cursorRow } : null) as T) : null),
          }),
        };
      },
    };
  }

  it("seeds open_prs for repos whose webhooks never arrived, and persists the walk position", async () => {
    const db = walkDb();
    const fx = makeFixture();
    // installations listing + one installation's repositories + its open pulls
    fx.routes.set("/app/installations", () => Response.json({ installations: [{ id: 42 }] }, { status: 200, headers: { "content-type": "application/json" } }));
    fx.routes.set("/installation/repositories", () =>
      Response.json({ repositories: [{ full_name: "parsanol/parsanol.github.io" }, { full_name: "parsanol/parsanol-rs" }] }, { status: 200, headers: { "content-type": "application/json" } }),
    );
    fx.routes.set("/repos/parsanol/parsanol.github.io/pulls", () =>
      Response.json([{ number: 120, user: { login: "someone" }, head: { sha: "1012340a" } }], { status: 200, headers: { "content-type": "application/json" } }),
    );
    fx.routes.set("/repos/parsanol/parsanol-rs/pulls", () => Response.json([], { status: 200, headers: { "content-type": "application/json" } }));

    const env = { GITHUB_APP_ID: "1", APP_PRIVATE_KEY: pem, WEBHOOK_SECRET: "w", OIDC_CLIENT_SECRET: "op-secret", DB: db as unknown as D1Database };
    const r = await discoverOpenPrsStep(env as never, fx.fetcher);
    expect(r.repos_seen).toBe(2);
    expect(r.prs_indexed).toBe(1);

    // the never-delivered PR is now IN the index, primed for the backfill
    const pending = await openPrsNeedingCheck(db as never, 10);
    expect(pending).toEqual([{ repo: "parsanol/parsanol.github.io", pr: 120, installation_id: 42, head_sha: "1012340a" }]);
    // the walk position persisted — and, finishing the last installation,
    // the loop restarts from the first installation (continuous re-walk)
    expect(r.wrapped).toBe(true);
    expect(await getWalkCursor(db as never)).toEqual({ instIndex: 0, repoOffset: 0 });

    // and the backfill finishes what the walk found
    fx.routes.set("/repos/parsanol/parsanol.github.io/pulls/120", () =>
      Response.json({ head: { sha: "1012340a" }, changed_files: 1, additions: 2, deletions: 0 }, { status: 200, headers: { "content-type": "application/json" } }),
    );
    fx.routes.set("/repos/parsanol/parsanol.github.io/pulls/120/commits", () =>
      Response.json([{ sha: "1012340a", author: { login: "someone", type: "User" }, commit: { author: { email: "s@x.example" } } }], { status: 200, headers: { "content-type": "application/json" } }),
    );
    const env2 = { GITHUB_APP_ID: "1", APP_PRIVATE_KEY: pem, WEBHOOK_SECRET: "w", OIDC_CLIENT_SECRET: "op-secret", DB: db as unknown as D1Database };
    const bf = await backfillMissingChecks(env2 as never, fx.fetcher);
    expect(bf.evaluated).toHaveLength(1);
    expect(await openPrsNeedingCheck(db as never, 10)).toEqual([]);
  });

  it("the walk wraps around and re-verifies (refreshes head shas)", async () => {
    const db = walkDb();
    await saveWalkCursor(db as never, { instIndex: 1, repoOffset: 0 }, "2026-12-01T00:00:00Z");
    const fx = makeFixture();
    fx.routes.set("/app/installations", () => Response.json({ installations: [{ id: 42 }] }, { status: 200, headers: { "content-type": "application/json" } }));
    fx.routes.set("/installation/repositories", () =>
      Response.json({ repositories: [{ full_name: "parsanol/parsanol-rs" }] }, { status: 200, headers: { "content-type": "application/json" } }),
    );
    fx.routes.set("/repos/parsanol/parsanol-rs/pulls", () => Response.json([], { status: 200, headers: { "content-type": "application/json" } }));
    const env = { GITHUB_APP_ID: "1", APP_PRIVATE_KEY: pem, WEBHOOK_SECRET: "w", OIDC_CLIENT_SECRET: "op-secret", DB: db as unknown as D1Database };
    const r = await discoverOpenPrsStep(env as never, fx.fetcher);
    expect(r.wrapped).toBe(true);
    expect(await getWalkCursor(db as never)).toEqual({ instIndex: 0, repoOffset: 0 });
  });
});
