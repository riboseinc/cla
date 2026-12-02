/**
 * Join-request queue (D1): operational state only. The LEGAL outcome
 * of an approval is an ocla-mod record in the data repo; this store
 * just tracks pending work for the PoC console (docs/design.md §4).
 */
import type { Env } from "../env";

export type JoinRequest = {
  id: string;
  oclaId: string;
  login: string;
  riboseSub: string;
  email: string | null;
  requestedAt: string;
  status: "pending" | "approved" | "rejected";
  decidedBy?: string | null;
  decidedAt?: string | null;
};

type D1Result<T> = { results?: T[] };
export interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      run(): Promise<unknown>;
      all<T>(): Promise<D1Result<T>>;
      first<T>(): Promise<T | null>;
    };
  };
}

export const d1 = (env: Env): D1Like | undefined => env.DB as D1Like | undefined;

export async function hasPendingRequest(db: D1Like, oclaId: string, login: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT id FROM join_requests WHERE ocla_id = ? AND login = ? AND status = 'pending' LIMIT 1")
    .bind(oclaId, login.toLowerCase())
    .first<{ id: string }>();
  return row !== null;
}

export async function requestJoin(
  db: D1Like,
  data: { oclaId: string; login: string; riboseSub: string; email?: string | null; requestedAt: string; id: string },
): Promise<void> {
  await db
    .prepare("INSERT INTO join_requests (id, ocla_id, login, ribose_sub, email, requested_at, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')")
    .bind(data.id, data.oclaId, data.login.toLowerCase(), data.riboseSub, data.email ?? null, data.requestedAt)
    .run();
}

export async function pendingRequests(db: D1Like, oclaId: string): Promise<JoinRequest[]> {
  const res = await db
    .prepare("SELECT * FROM join_requests WHERE ocla_id = ? AND status = 'pending' ORDER BY requested_at")
    .bind(oclaId)
    .all<Record<string, unknown>>();
  return (res.results ?? []).map(rowToRequest);
}

export async function decideRequest(db: D1Like, id: string, decision: "approved" | "rejected", by: string, at: string): Promise<boolean> {
  const row = await db.prepare("SELECT id, status FROM join_requests WHERE id = ? LIMIT 1").bind(id).first<{ id: string; status: string }>();
  if (!row || row.status !== "pending") return false;
  await db.prepare("UPDATE join_requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?").bind(decision, by, at, id).run();
  return true;
}

const rowToRequest = (r: Record<string, unknown>): JoinRequest => ({
  id: String(r["id"]),
  oclaId: String(r["ocla_id"]),
  login: String(r["login"]),
  riboseSub: String(r["ribose_sub"]),
  email: (r["email"] as string) ?? null,
  requestedAt: String(r["requested_at"]),
  status: r["status"] as JoinRequest["status"],
  decidedBy: (r["decided_by"] as string) ?? null,
  decidedAt: (r["decided_at"] as string) ?? null,
});

/** Staff-console audit trail (migrations/0002). Fail-soft: an audit
 *  failure never blocks the action it records, but it THROWS on test
 *  fixtures that pass a db. */
export async function audit(db: D1Like | undefined, entry: { actor: string; action: string; target?: string; detail?: string; at: string; id: string }): Promise<void> {
  if (!db) return;
  await db
    .prepare("INSERT INTO audit_log (id, at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(entry.id, entry.at, entry.actor, entry.action, entry.target ?? null, entry.detail ?? null)
    .run();
}

// ---- commit-email verification challenges (issue #115) ----

export type EmailChallenge = {
  id: string;
  tokenHash: string;
  riboseSub: string;
  login: string;
  email: string;
  createdAt: string;
  expiresAt: string;
  consumedAt?: string | null;
};

export async function createEmailChallenge(
  db: D1Like,
  data: { id: string; tokenHash: string; riboseSub: string; login: string; email: string; createdAt: string; expiresAt: string },
): Promise<void> {
  await db
    .prepare("INSERT INTO email_challenges (id, token_hash, ribose_sub, login, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(data.id, data.tokenHash, data.riboseSub, data.login.toLowerCase(), data.email.toLowerCase(), data.createdAt, data.expiresAt)
    .run();
}

/** The live (unconsumed, unexpired) challenge for a token hash. */
export async function liveEmailChallenge(db: D1Like, tokenHash: string, nowIso: string): Promise<EmailChallenge | undefined> {
  const row = await db
    .prepare("SELECT * FROM email_challenges WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ? LIMIT 1")
    .bind(tokenHash, nowIso)
    .first<Record<string, unknown>>();
  return row ? rowToEmailChallenge(row) : undefined;
}

/** One-time consume: false when another click already spent the link. */
export async function consumeEmailChallenge(db: D1Like, id: string, at: string): Promise<boolean> {
  const row = await db.prepare("SELECT id, consumed_at FROM email_challenges WHERE id = ? LIMIT 1").bind(id).first<{ id: string; consumed_at: string | null }>();
  if (!row || row.consumed_at) return false;
  await db.prepare("UPDATE email_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL").bind(at, id).run();
  return true;
}

const rowToEmailChallenge = (r: Record<string, unknown>): EmailChallenge => ({
  id: String(r["id"]),
  tokenHash: String(r["token_hash"]),
  riboseSub: String(r["ribose_sub"]),
  login: String(r["login"]),
  email: String(r["email"]),
  createdAt: String(r["created_at"]),
  expiresAt: String(r["expires_at"]),
  consumedAt: (r["consumed_at"] as string) ?? null,
});

// ---- the write-back sweep queue (issue #59) ----

export async function enqueueSweep(db: D1Like, login: string): Promise<void> {
  await db
    .prepare("INSERT INTO sweep_queue (login, queued_at, attempts, cursor) VALUES (?, ?, 0, NULL) ON CONFLICT (login) DO UPDATE SET queued_at = excluded.queued_at")
    .bind(login.toLowerCase(), new Date().toISOString())
    .run();
}

/** The oldest queued login, with its saved cursor (null = start fresh). */
export async function claimSweep(db: D1Like): Promise<{ login: string; attempts: number; cursor: unknown } | undefined> {
  const row = await db
    .prepare("SELECT login, attempts, cursor FROM sweep_queue ORDER BY queued_at ASC LIMIT 1")
    .bind()
    .first<{ login: string; attempts: number; cursor: unknown }>();
  return row ?? undefined;
}

export async function saveSweepCursor(db: D1Like, login: string, attempts: number, cursor: unknown): Promise<void> {
  await db
    .prepare("UPDATE sweep_queue SET attempts = ?, cursor = ? WHERE login = ?")
    .bind(attempts, cursor === null ? null : JSON.stringify(cursor), login)
    .run();
}

export async function completeSweep(db: D1Like, login: string): Promise<void> {
  await db
    .prepare("DELETE FROM sweep_queue WHERE login = ?")
    .bind(login)
    .run();
}

// ---- the open-PR index (rnpgp/rnp#2587) ----
// Populated by the pull_request webhooks the app already receives. The
// sweep reads a login's rows directly instead of walking every
// installation and repository per login.

export type OpenPrRow = {
  repo: string;
  pr: number;
  login: string;
  installationId: number;
  headSha: string | null;
};

export async function upsertOpenPr(db: D1Like, row: OpenPrRow): Promise<void> {
  await db
    .prepare("INSERT INTO open_prs (repo, pr, login, installation_id, head_sha, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (repo, pr) DO UPDATE SET login = excluded.login, installation_id = excluded.installation_id, head_sha = excluded.head_sha, updated_at = excluded.updated_at")
    .bind(row.repo.toLowerCase(), row.pr, row.login.toLowerCase(), row.installationId, row.headSha ?? null, new Date().toISOString())
    .run();
}

export async function removeOpenPr(db: D1Like, repo: string, pr: number): Promise<void> {
  await db.prepare("DELETE FROM open_prs WHERE repo = ? AND pr = ?").bind(repo.toLowerCase(), pr).run();
}

export async function openPrsForLogin(db: D1Like, login: string): Promise<OpenPrRow[]> {
  const res = await db
    .prepare("SELECT repo, pr, login, installation_id, head_sha FROM open_prs WHERE login = ? ORDER BY updated_at ASC")
    .bind(login.toLowerCase())
    .all<{ repo: string; pr: number; installation_id: number; head_sha: string | null }>();
  return (res.results ?? []).map((r) => ({ repo: r.repo, pr: r.pr, login, installationId: r.installation_id, headSha: r.head_sha }));
}

/** Webhook liveness (ops observability): per-org last PR-event times
 *  from the open_prs index. A starving org is a delivery outage, not a
 *  quiet day — metanorma/metanorma went a full day without a single
 *  event while every sibling repo flowed (2026-11-28), and nobody
 *  noticed until a maintainer hit a forever-"Expected" required check. */
export type WebhookOrgHealth = { org: string; repos: number; prs: number; last_event: string };

export async function webhookHealthByOrg(db: D1Like): Promise<WebhookOrgHealth[]> {
  const res = await db
    .prepare(
      "SELECT substr(repo, 1, instr(repo, '/') - 1) AS org, COUNT(DISTINCT repo) AS repos, COUNT(*) AS prs, MAX(updated_at) AS last_event FROM open_prs GROUP BY org ORDER BY last_event DESC",
    )
    .bind()
    .all<{ org: string; repos: number; prs: number; last_event: string }>();
  return res.results ?? [];
}

export type WebhookRepoHealth = { repo: string; prs: number; last_event: string };

export async function webhookHealthByRepo(db: D1Like, org: string): Promise<WebhookRepoHealth[]> {
  const res = await db
    .prepare(
      "SELECT repo, COUNT(*) AS prs, MAX(updated_at) AS last_event FROM open_prs WHERE repo LIKE ? GROUP BY repo ORDER BY last_event DESC",
    )
    .bind(`${org.toLowerCase()}/%`)
    .all<{ repo: string; prs: number; last_event: string }>();
  return res.results ?? [];
}

/** The head sha this App last posted a cla/ribose verdict run for
 *  (issue #148 backfill bookkeeping). Best-effort by the caller. */
export async function markOpenPrEvaluated(db: D1Like, repo: string, pr: number, sha: string): Promise<void> {
  await db
    .prepare("UPDATE open_prs SET evaluated_sha = ? WHERE repo = ? AND pr = ?")
    .bind(sha, repo.toLowerCase(), pr)
    .run();
}

/** Indexed PR heads whose required check has not been posted yet: the
 *  backfill pass's work list. evaluated_sha != head_sha covers both
 *  never-evaluated rows and rows re-pushed since the last verdict. */
export async function openPrsNeedingCheck(db: D1Like, limit: number): Promise<Array<{ repo: string; pr: number; installation_id: number; head_sha: string }>> {
  const res = await db
    .prepare("SELECT repo, pr, installation_id, head_sha FROM open_prs WHERE head_sha IS NOT NULL AND (evaluated_sha IS NULL OR evaluated_sha != head_sha) ORDER BY updated_at DESC LIMIT ?")
    .bind(limit)
    .all<{ repo: string; pr: number; installation_id: number; head_sha: string }>();
  return res.results ?? [];
}

/** The discovery walk's position (issue #148 recurrence): where the
 *  per-cron enumeration of installations x repositories left off. One
 *  row, always. */
export type WalkCursor = { instIndex: number; repoOffset: number };

export async function getWalkCursor(db: D1Like): Promise<WalkCursor | undefined> {
  const row = await db
    .prepare("SELECT cursor_json FROM walk_cursor WHERE id = 1")
    .bind()
    .first<{ cursor_json: string }>();
  if (!row?.cursor_json) return undefined;
  try {
    const parsed = JSON.parse(row.cursor_json) as { instIndex?: unknown; repoOffset?: unknown };
    if (typeof parsed.instIndex !== "number" || typeof parsed.repoOffset !== "number") return undefined;
    return { instIndex: parsed.instIndex, repoOffset: parsed.repoOffset };
  } catch {
    return undefined;
  }
}

export async function saveWalkCursor(db: D1Like, cursor: WalkCursor, at: string): Promise<void> {
  await db
    .prepare("INSERT INTO walk_cursor (id, cursor_json, updated_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET cursor_json = excluded.cursor_json, updated_at = excluded.updated_at")
    .bind(JSON.stringify(cursor), at)
    .run();
}
