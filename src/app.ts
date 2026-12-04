import { Hono } from "hono";
import { KERNEL_VERSION } from "@riboseinc/cla-kernel";
import type { Env } from "./env";
import type { FetchLike } from "./github/api";
import { GENERATED_CONFIG } from "./generated/config";
import { parseEvent, verifyWebhookSignature, installationId, repoFullName } from "./github/webhook";
import { GithubApi } from "./github/api";
import { evaluatePullRequest, evaluateDefaultBranchPush, closeMergedPullRequest, handleAgreeCommand, handleIssueAgreeCommand, handleThirdPartyCommand, handleMetaCommand, preRegisterRepos, preRegisterInstallation, PRE_REGISTER_BATCH, type EnforcementDeps } from "./enforcement/handler";
import { enqueueSweepFor, drainSweepStep } from "./enforcement/sweep";
import { repoCoverageStep, DEFAULT_REPOS_PER_STEP, DEFAULT_COMMIT_WINDOW } from "./enforcement/report";
import { CHECK_NAME } from "./enforcement/checks";
import { discover, authorizationRequest, exchangeCode, verifyIdToken, resetOidcCaches } from "./portal/oidc";
import { githubAuthorizeUrl, exchangeGithubCode, fetchGithubUser, randomToken } from "./portal/github-oauth";
import { SESSION_COOKIE, CSRF_COOKIE, makeSessionCookie, readSessionCookie, makeStateCookie, readStateCookie, newCsrfToken } from "./portal/session";
import { readAttributionToken, optionKey } from "./portal/attribution";
import { readCompletionToken, parseAgreeCommand, parseThirdPartyCommand, parseMetaCommand } from "./portal/completion";
import { signEnrollmentToken, readEnrollmentToken } from "./portal/enroll";
import { normalizeCommitEmail, emailChallengeHash, EMAIL_CHALLENGE_TTL_MS } from "./portal/emails";
import { loadSnapshot, oclaForSlug } from "./store/load";
import { makeListRecords } from "./store/github-store";
import { kernelEditions } from "./config";
import { d1, hasPendingRequest, requestJoin, pendingRequests, decideRequest, audit, createEmailChallenge, liveEmailChallenge, consumeEmailChallenge, upsertOpenPr, removeOpenPr, markOpenPrEvaluated, webhookHealthByOrg, webhookHealthByRepo } from "./store/db";
import { verifyEvidence } from "./store/evidence";
import { sha256Hex } from "./portal/oidc";
import { sendMail, mailDeps } from "./notify/mail";
import { fetchPrHeadSha } from "./github/pulls";
import { appendRecord } from "./store/write";
import { readCookie, sessionOf, csrfOk, signerView, editionText, portalApi, iclaRecordId } from "./portal/helpers";
import { TOKEN_CACHE, ETAG_CACHE } from "./cache";

/**
 * The Hono app behind a thin worker entry (src/index.ts). Dependency
 * injection keeps every leg drivable from vitest via app.fetch with
 * no doubles (docs/design.md §10).
 */
export function createApp(env: Env, overrides?: { fetcher?: FetchLike; now?: () => number }) {
  const now = overrides?.now ?? (() => Date.now());
  const fetcher = overrides?.fetcher ?? fetch;
  const identity = GENERATED_CONFIG.identity;
  const portalBase = `https://${GENERATED_CONFIG.instance.portalHost}`;
  // The identity's OIDC calls ride the service binding when wired —
  // same-account delivery with no public-edge detour. Unset: plain fetch.
  const identityFetcher: FetchLike = env.IDENTITY
    ? ((input, init) => env.IDENTITY!.fetch(typeof input === "string" ? new Request(input, init) : (input as Request)) as Promise<Response>)
    : fetcher;
  const app = new Hono<{ Bindings: Env }>();

  // Current edition pointers (public — versions + hashes only, never
  // the signer record): the site islands render the instrument from here.
  app.get("/editions", (c) => {
    const e = kernelEditions(GENERATED_CONFIG);
    return c.json({ icla: e.icla, ocla: e.ocla });
  });

  // Status-service probe target: content-assertable, cheap, honest.
  app.get("/healthz", (c) =>
    c.json({ service: "ribose-cla", status: "ok", kernel: KERNEL_VERSION, instance: GENERATED_CONFIG.instance.name }),
  );

  // Deployed edition text is public: it is the agreement a signer must
  // read BEFORE signing in (and the hash is displayed alongside it).
  // No session, no portal secret required.
  app.get("/agreements/text/:kind/:version", (c) => {
    const kind = c.req.param("kind");
    if (kind !== "icla" && kind !== "ocla") return c.json({ error: "unknown kind" }, 404);
    const e = editionText(GENERATED_CONFIG, kind, c.req.param("version"));
    if (!e) return c.json({ error: "no such edition" }, 404);
    return c.json({ kind, version: c.req.param("version"), sha256: e.sha256, text: e.text });
  });

  // The public landing, the ICLA page, and the OCLA execution page are
  // the site's Astro islands (site/src/pages) — the wrapper routes
  // every non-API path there. This Hono app serves the JSON APIs and
  // the webhook only; there is no second serving layer.

  // ---- GitHub webhook (fail-closed: no secret configured -> closed) ----
  const webhookSecret = env.WEBHOOK_SECRET;
  if (webhookSecret) {
    app.post("/api/github/webhook", async (c) => {
      const raw = await c.req.text();
      const sig = c.req.header("x-hub-signature-256");
      if (!(await verifyWebhookSignature(raw, sig, webhookSecret))) {
        return c.json({ error: "invalid signature" }, 401);
      }
      const evt = parseEvent(c.req.header("x-github-event"), raw);
      if (!evt) return c.json({ error: "unparseable payload" }, 400);

      const api = new GithubApi({
        fetcher,
        now,
        appId: env.GITHUB_APP_ID ?? "",
        privateKeyPem: (env.APP_PRIVATE_KEY ?? "").replaceAll("\\n", "\n"),
        tokenCache: TOKEN_CACHE,
        etagCache: ETAG_CACHE,
      });
      // The comment-command join boundary (issue #57): the handler
      // stays D1/mail-free; the app owns the queue and the PoC notify.
      const deps: EnforcementDeps = {
        api,
        config: GENERATED_CONFIG,
        attributionSecret: env.OIDC_CLIENT_SECRET,
        requestJoin: async (oclaId, login) => {
          const db = d1(env);
          if (!db) return { requested: false };
          if (await hasPendingRequest(db, oclaId, login)) return { requested: false };
          await requestJoin(db, {
            id: randomToken(),
            oclaId,
            login,
            riboseSub: "",
            email: null,
            requestedAt: new Date(now()).toISOString(),
          });
          const loaded = await loadSnapshot(
            { listRecords: makeListRecords(api, GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo) },
            kernelEditions(GENERATED_CONFIG),
          );
          const ocla = loaded.snapshot.oclas.find((o) => o.id === oclaId);
          const pocEmail = ocla ? loaded.oclaPocs[ocla.id] : undefined;
          const pending = db ? await pendingRequests(db, oclaId) : [];
          const digest = pending.length >= GENERATED_CONFIG.coverage.notify.digestThreshold;
          if (ocla && pocEmail) {
            await sendMail(
              mailDeps(env, GENERATED_CONFIG.coverage.notify.from, digest, fetcher),
              pocEmail,
              `CLA join request for ${ocla.orgSlug}`,
              `@${login} requests Schedule-A coverage under your Organization CLA (via a pull-request comment). Approve or reject at ${portalBase}/admin-orgs/${ocla.orgSlug}.`,
            );
          }
          return { requested: true };
        },
      };

      try {
        if (evt.event === "pull_request" && ["opened", "synchronize", "reopened"].includes(evt.action ?? "")) {
          const pr = evt.payload["pull_request"] as Record<string, unknown> | undefined;
          const head = pr?.["head"] as Record<string, unknown> | undefined;
          const number = evt.payload["number"];
          const repo = repoFullName(evt.payload);
          const inst = installationId(evt.payload);
          const sha = typeof head?.["sha"] === "string" ? head["sha"] : undefined;
          if (!pr || !repo || !inst || !sha || typeof number !== "number") {
            return c.json({ error: "payload missing expected fields" }, 400);
          }
          // Keep the open-PR index fresh (rnpgp/rnp#2587): the sweep reads
          // this table instead of enumerating the estate per login.
          // Excluded repos (repos_without_cla) never enter the index.
          const prLogin = pr["user"] && typeof pr["user"] === "object" ? ((pr["user"] as Record<string, unknown>)["login"] as string | undefined) : undefined;
          const idb = d1(env);
          if (idb && prLogin && !GENERATED_CONFIG.coverage.reposWithoutCla.includes(repo.toLowerCase())) {
            try {
              await upsertOpenPr(idb, { repo, pr: number, login: prLogin, installationId: inst, headSha: sha });
            } catch {
              // index upkeep is best-effort; the walk remains the fallback
            }
          }
          const r = await evaluatePullRequest(deps, { installationId: inst, repoFullName: repo, prNumber: number, headSha: sha });
          // Backfill bookkeeping (issue #148): record the verdict head so
          // the cron never re-posts for it. Best-effort — the verdict is
          // already on GitHub either way, and the backfill self-heals.
          if (r.handled && idb) {
            try {
              await markOpenPrEvaluated(idb, repo, number, sha);
            } catch {
              // bookkeeping is best-effort
            }
          }
          return c.json({ ok: true, outcome: r.outcome });
        }
        if (evt.event === "pull_request" && evt.action === "closed") {
          const pr = evt.payload["pull_request"] as Record<string, unknown> | undefined;
          const number = evt.payload["number"];
          const repo = repoFullName(evt.payload);
          const inst = installationId(evt.payload);
          {
            // A closed PR is no longer open: drop it from the sweep index
            // (re-opened PRs are re-indexed by the reopened event).
            const idb = d1(env);
            if (idb && repo && typeof number === "number") {
              try {
                await removeOpenPr(idb, repo, number);
              } catch {
                // best-effort
              }
            }
          }
          if (pr?.["merged"] !== true || !repo || !inst || typeof number !== "number") {
            return c.json({ ok: true, ignored: "closed-without-merge" });
          }
          const r = await closeMergedPullRequest(deps, { installationId: inst, repoFullName: repo, prNumber: number });
          return c.json({ ok: true, closing: r.posted });
        }
        if (evt.event === "issue_comment" && evt.action === "created") {
          const comment = evt.payload["comment"] as Record<string, unknown> | undefined;
          const issue = evt.payload["issue"] as Record<string, unknown> | undefined;
          const number = evt.payload["number"] ?? issue?.["number"];
          const repo = repoFullName(evt.payload);
          const inst = installationId(evt.payload);
          const bodyText = typeof comment?.["body"] === "string" ? (comment["body"] as string) : "";
          const commenter = comment?.["user"] && typeof comment["user"] === "object" ? ((comment["user"] as Record<string, unknown>)["login"] as string | undefined) : undefined;
          const commenterId = comment?.["user"] && typeof comment["user"] === "object" ? ((comment["user"] as Record<string, unknown>)["id"] as number | undefined) : undefined;
          const isPr = issue?.["pull_request"] !== undefined;
          const prAuthor = issue?.["user"] && typeof issue["user"] === "object" ? ((issue["user"] as Record<string, unknown>)["login"] as string | undefined) : undefined;
          if (!comment || !issue || !repo || !inst || typeof number !== "number" || !commenter || !prAuthor) {
            return c.json({ error: "payload missing expected fields" }, 400);
          }
          if (commenter.endsWith("[bot]")) {
            return c.json({ ok: true, ignored: "bot comment" });
          }
          if (!isPr) {
            // Plain-issue commands: only the self-service signature —
            // the signature venue's "empty pull request" (GitHub has
            // no empty PRs; the sign-here issue is the clickwrap
            // comment). Elections and join requests stay PR-scoped.
            const issueAgree = parseAgreeCommand(bodyText);
            if (!issueAgree || (issueAgree.kind !== "icla-completion" && issueAgree.kind !== "icla-elect")) {
              return c.json({ ok: true, ignored: "not a command on a PR" });
            }
            const r = await handleIssueAgreeCommand(deps, { installationId: inst, repoFullName: repo, issueNumber: number, commenter, commenterId });
            if (r.signed) await enqueueSweepFor(env, [commenter]);
            return c.json({ ok: true, replied: r.replied, reason: r.reason });
          }
          const args = { installationId: inst, repoFullName: repo, prNumber: number, commenter, commenterId, prAuthor };
          let r: { replied: boolean; reason?: string; signed?: boolean };
          const meta = parseMetaCommand(bodyText);
          if (meta) {
            r = await handleMetaCommand(deps, { ...args, command: meta });
          } else {
            const agree = parseAgreeCommand(bodyText);
            if (agree) {
              r = await handleAgreeCommand(deps, { ...args, command: agree });
            } else {
              const thirdParty = parseThirdPartyCommand(bodyText);
              if (!thirdParty) return c.json({ ok: true, ignored: "not a command on a PR" });
              r = await handleThirdPartyCommand(deps, { ...args, command: thirdParty });
            }
          }
          // Queue the signer's other PRs; this one already re-ran inline.
          if (r.signed) await enqueueSweepFor(env, [commenter]);
          return c.json({ ok: true, replied: r.replied, reason: r.reason });
        }
        if (evt.event === "check_run" && evt.action === "rerequested") {
          // A maintainer clicked "Re-run" on our check: evaluate NOW, so
          // the refresh reflects signatures that landed since the last run.
          const run = evt.payload["check_run"] as Record<string, unknown> | undefined;
          const name = typeof run?.["name"] === "string" ? (run["name"] as string) : undefined;
          if (name !== CHECK_NAME) return c.json({ ok: true, ignored: "check_run/rerequested (not ours)" });
          const prs = Array.isArray(run?.["pull_requests"]) ? (run!["pull_requests"] as Array<Record<string, unknown>>) : [];
          const number = prs[0]?.["number"];
          const repo = repoFullName(evt.payload);
          const inst = installationId(evt.payload);
          const sha = typeof run?.["head_sha"] === "string" ? (run["head_sha"] as string) : undefined;
          if (!repo || !inst || typeof number !== "number" || !sha) {
            return c.json({ error: "payload missing expected fields" }, 400);
          }
          const r = await evaluatePullRequest(deps, { installationId: inst, repoFullName: repo, prNumber: number, headSha: sha });
          return c.json({ ok: true, outcome: r.outcome });
        }
        if ((evt.event === "installation_repositories" && evt.action === "added") || (evt.event === "installation" && evt.action === "created")) {
          const inst = installationId(evt.payload);
          if (!inst) return c.json({ error: "payload missing installation id" }, 400);
          const repos =
            evt.event === "installation"
              ? reposFromInstallation(evt.payload)
              : (evt.payload["repositories_added"] as Array<Record<string, unknown>> | undefined)?.map((r) => r["full_name"] as string).filter(Boolean) ?? [];
          const outcome = await preRegisterRepos(deps, inst, repos);
          // Systemic failure (every repo failed) stays an honest 503 so
          // GitHub redelivers; partial failure is reported, not thrown,
          // and the deferred remainder is finished by POST /admin/preregister
          // (idempotent) rather than by a redelivery that would replay the
          // same batch from the start.
          if (outcome.done.length === 0 && outcome.failed.length > 0) {
            return c.json({ error: `pre-registration failed: ${outcome.failed[0]!.reason}`, failed: outcome.failed }, 503);
          }
          return c.json({ ok: true, preregistered: outcome.done, failed: outcome.failed, deferred: outcome.deferred.length });
        }
        if (evt.event === "check_suite" && evt.action === "requested") {
          // Fires for pushes AND "Re-run all checks". A PR-branch suite
          // belongs to the pull_request legs; only the default branch
          // is this leg's business.
          const suite = evt.payload["check_suite"] as Record<string, unknown> | undefined;
          const repository = evt.payload["repository"] as Record<string, unknown> | undefined;
          const branch = typeof suite?.["head_branch"] === "string" ? (suite["head_branch"] as string) : undefined;
          const defaultBranch = typeof repository?.["default_branch"] === "string" ? (repository["default_branch"] as string) : undefined;
          const headSha = typeof suite?.["head_sha"] === "string" ? (suite["head_sha"] as string) : undefined;
          const before = typeof suite?.["before"] === "string" ? (suite["before"] as string) : undefined;
          const repo = repoFullName(evt.payload);
          const inst = installationId(evt.payload);
          if (!suite || !repo || !inst || !headSha || !before || !branch || !defaultBranch) {
            return c.json({ error: "payload missing expected fields" }, 400);
          }
          if (branch !== defaultBranch) {
            return c.json({ ok: true, ignored: "check_suite on a non-default branch (the pull_request legs own it)" });
          }
          const r = await evaluateDefaultBranchPush(deps, { installationId: inst, repoFullName: repo, headSha, before });
          return c.json({ ok: true, outcome: r.outcome });
        }
        return c.json({ ok: true, ignored: `${evt.event}/${evt.action ?? "*"}` });
      } catch (e) {
        // Fail-closed honesty: enforcement failures are returned as the
        // error they are — GitHub will redeliver; we never fake a pass.
        console.error("webhook failure", (e as Error).stack ?? String(e));
        return c.json({ error: `enforcement failed: ${(e as Error).message}` }, 503);
      }
    });
  }

  // ---- Portal (fail-closed: identity secret + GitHub client id configured) ----
  if (env.OIDC_CLIENT_SECRET && env.GITHUB_APP_CLIENT_ID && env.GITHUB_APP_CLIENT_SECRET) {
    const cookieOpts = (maxAge: number) => `; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
    // The sign-in flow cookie spans TWO OAuth round-trips (GitHub App then
    // Ribose ID) with a human between them. It ships as a SESSION cookie
    // (no Max-Age): Safari's ITP purges persistent cookies set inside
    // cross-site redirect chains, which silenced every sign-in there.
    // The time bound is enforced inside the signed payload (30 min).
    // The sign-in dance carries ALL flow context in the OAuth `state`
    // parameter itself: an HMAC-signed envelope (session secret; same
    // construction as the state cookie it replaces) — flow kind, PKCE
    // verifier, and any completion carry. NO COOKIES anywhere in the
    // dance: Safari's bounce-tracking defense purges the entire cookie
    // jar of a site whose decorated callback URLs (?code=&state=)
    // redirect away instantly, which silently killed every cookie-borne
    // flow there. The envelope rides the URL, is tamper-proof, and
    // expires in 30 minutes. The PKCE verifier transits GitHub's
    // authorize page inside it — the exchange still requires the client
    // secret, so the verifier alone grants nothing.
    const validNext = (v: string | undefined) => (v && /^\/[A-Za-z0-9/_-]*$/.test(v) ? v : undefined);
    const signInExpired = (c: { redirect: (url: string, status?: 303) => Response }) =>
      c.redirect(`${portalBase}/?signin=expired`, 303);
    // The CSRF token is the double-submit's readable half: the page's own
    // script must read it and echo it in the form, so no HttpOnly here.
    const csrfCookieOpts = (maxAge: number) => `; Path=/; Secure; SameSite=Lax; Max-Age=${maxAge}`;

    app.get("/signin/ribose", async (c) => {
      // Identity-first: the handle comes from the Ribose ID token's
      // github_handle claim — the login the upstream sign-in itself
      // proved. One standard sign-in consent, no App authorization
      // screen; the dual flow (/signin/github) keeps the portal-owned
      // re-proof for those who want it.
      const discovery = await discover(identity.issuer, identityFetcher, now());
      const auth = await authorizationRequest(discovery, identity.clientId, `${portalBase}/callback/ribose`, randomToken);
      const next = validNext(c.req.query("next"));
      const tlogin = c.req.query("tlogin");
      const state = await makeStateCookie(env.OIDC_CLIENT_SECRET!, { flow: "ribose", verifier: auth.verifier, ...(next ? { next } : {}), ...(tlogin ? { tlogin } : {}) }, now());
      auth.url.searchParams.set("state", state);
      return c.redirect(auth.url.toString());
    });

    app.get("/signin/github", async (c) => {
      // Carry any pending flow context (a completion link set next/tlogin
      // before the page rendered) into the fresh round — via the query
      // string the page's own sign-in links pass through.
      const next = validNext(c.req.query("next"));
      const tlogin = c.req.query("tlogin");
      const url = githubAuthorizeUrl(env.GITHUB_APP_CLIENT_ID!, `${portalBase}/callback/github`, "unused");
      const state = await makeStateCookie(env.OIDC_CLIENT_SECRET!, { flow: "github", ...(next ? { next } : {}), ...(tlogin ? { tlogin } : {}) }, now());
      url.searchParams.set("state", state);
      return c.redirect(url.toString());
    });

    app.get("/callback/github", async (c) => {
      const code = c.req.query("code");
      const state = c.req.query("state");
      const flow = await readStateCookie(env.OIDC_CLIENT_SECRET!, state, now());
      if (!flow || flow["flow"] !== "github" || !code) {
        // A human is on the other end of this link: the expired/tampered
        // state lands them on the landing page (with the marker for a
        // banner) instead of a raw JSON body.
        return signInExpired(c);
      }
      const token = await exchangeGithubCode(env.GITHUB_APP_CLIENT_ID!, env.GITHUB_APP_CLIENT_SECRET!, code, `${portalBase}/callback/github`, state, fetcher);
      const user = await fetchGithubUser(token, fetcher);
      // Handle proven — now the identity round (JIT via GitHub upstream),
      // carrying the proven handle inside the new envelope.
      const discovery = await discover(identity.issuer, identityFetcher, now());
      const auth = await authorizationRequest(discovery, identity.clientId, `${portalBase}/callback/ribose`, randomToken);
      const riboseState = await makeStateCookie(env.OIDC_CLIENT_SECRET!, { flow: "ribose", verifier: auth.verifier, ghLogin: user.login.toLowerCase(), ghId: String(user.id), ...(user.name ? { ghName: user.name } : {}), ...(flow["next"] ? { next: flow["next"] } : {}), ...(flow["tlogin"] ? { tlogin: flow["tlogin"] } : {}) }, now());
      auth.url.searchParams.set("state", riboseState);
      return c.redirect(auth.url.toString());
    });

    app.get("/callback/ribose", async (c) => {
      const code = c.req.query("code");
      const state = c.req.query("state");
      const flow = await readStateCookie(env.OIDC_CLIENT_SECRET!, state, now());
      if (!flow || flow["flow"] !== "ribose" || !code) {
        return signInExpired(c);
      }
      // Any failure past the guard is logged with its stack (the Worker
      // tail is the diagnostic record) and answered honestly — a bare
      // 500 page, never a fake success.
      try {
      const discovery = await discover(identity.issuer, identityFetcher, now());
      const idToken = await exchangeCode(discovery, identity.clientId, env.OIDC_CLIENT_SECRET!, `${portalBase}/callback/ribose`, code, flow["verifier"]!, identityFetcher);
      const claims = await verifyIdToken(discovery, idToken, identity.issuer, identity.clientId, identityFetcher, now());

      // Bind the handle. Dual flow: the GitHub App leg proved it (on the
      // flow cookie). Identity-first: the token's github_handle — the
      // login the upstream sign-in itself proved — canonicalized live
      // against GitHub so the record pins the numeric account id and a
      // renamed-and-reclaimed handle cannot masquerade.
      const claimHandle = typeof claims.github_handle === "string" && claims.github_handle !== "" ? claims.github_handle.toLowerCase() : undefined;
      const ghLogin = typeof flow["ghLogin"] === "string" ? flow["ghLogin"].toLowerCase() : claimHandle;
      if (!ghLogin) {
        return c.json({ error: "this Ribose ID account carries no linked GitHub identity — sign in with GitHub" }, 403);
      }
      const api = new GithubApi({ fetcher, now, appId: env.GITHUB_APP_ID ?? "", privateKeyPem: (env.APP_PRIVATE_KEY ?? "").replaceAll("\\n", "\n"), tokenCache: TOKEN_CACHE, etagCache: ETAG_CACHE });
      let githubId: number;
      if (typeof flow["ghId"] === "string") {
        githubId = Number(flow["ghId"]);
      } else {
        const res = await api.request(GENERATED_CONFIG.github.dataInstallationId, "GET", `/users/${ghLogin}`);
        const doc = res.status === 200 ? (JSON.parse(res.body) as Record<string, unknown>) : undefined;
        const resolvedLogin = typeof doc?.["login"] === "string" ? (doc["login"] as string).toLowerCase() : undefined;
        if (res.status !== 200 || resolvedLogin !== ghLogin || typeof doc?.["id"] !== "number") {
          return c.json({ error: "the linked GitHub handle could not be verified against GitHub" }, 503);
        }
        githubId = doc["id"] as number;
      }
      const ghName = typeof flow["ghName"] === "string" ? flow["ghName"] : undefined;

      // Both identities proven: write the LINK record (append-only).
      // A repeated sign-in must NOT append a second identical binding:
      // the existing (github_id, sub, login) record is already the truth.
      const { links } = await loadSnapshot(
        { listRecords: makeListRecords(api, GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo, ["link/"]) },
        kernelEditions(GENERATED_CONFIG),
      );
      const alreadyLinked = links.some((l) => l.githubId === githubId && l.riboseSub === claims.sub && l.githubLogin.toLowerCase() === ghLogin.toLowerCase());
      if (!alreadyLinked) {
        await appendRecord(
          { api, installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now },
          "link",
          { ribose_id_sub: claims.sub, github_login: ghLogin, github_id: githubId, linked_at: new Date(now()).toISOString(), source: typeof flow["ghLogin"] === "string" ? "portal-dual-flow" : "portal-identity-link" },
        );
      }

      const csrf = newCsrfToken();
      c.header("Set-Cookie", `${SESSION_COOKIE}=${await makeSessionCookie(env.OIDC_CLIENT_SECRET!, { sub: claims.sub, login: ghLogin, githubId, ...(ghName ? { name: ghName } : {}), email: typeof claims.email === "string" ? claims.email : undefined, emailVerified: claims.email_verified === true }, now())}${cookieOpts(8 * 3600)}`);
      c.header("Set-Cookie", `${CSRF_COOKIE}=${csrf}${csrfCookieOpts(8 * 3600)}`, { append: true });
      // a completion flow insists the proven handle is the invited login
      if (flow["tlogin"] && flow["tlogin"] !== ghLogin) {
        return c.json({ error: "only the committer may complete this signature" }, 403);
      }
      // Land on a REAL page, not another redirect: Safari's bounce
      // tracking defense purges site cookies for decorated URLs that
      // redirect away instantly — ending the chain on a genuine 200 page
      // is what makes the session cookie stick. The page hands off.
      const dest = `${portalBase}${flow["next"] ?? "/agreements"}`;
      return c.html(
        `<!doctype html><meta charset="utf-8"><title>Signed in — Ribose CLA</title>` +
          `<meta http-equiv="refresh" content="1;url=${dest}">` +
          `<p style="font:16px/1.6 system-ui,sans-serif;padding:2rem">Signed in as <strong>${ghLogin}</strong> — continuing…` +
          ` <a href="${dest}" style="color:#0366d6">Continue</a></p>`,
      );
      } catch (e) {
        console.error("callback/ribose failed", (e as Error).stack ?? String(e));
        return c.html(
          `<!doctype html><meta charset="utf-8"><title>Sign-in failed — Ribose CLA</title>` +
            `<p style="font:16px/1.6 system-ui,sans-serif;padding:2rem">The sign-in could not complete. <a href="/signin/ribose" style="color:#0366d6">Start over</a>.</p>`,
        );
      }
    });

    app.get("/logout", (c) => {
      c.header("Set-Cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0`, { append: true });
      c.header("Set-Cookie", `${CSRF_COOKIE}=; Path=/; HttpOnly; Max-Age=0`, { append: true });
      return c.redirect(`${portalBase}/`, 303);
    });

    // ---- My agreements + ICLA signing (docs/design.md §4) ----
    const ses = async (c: { req: { header: (h: string) => string | undefined } }) => sessionOf(env, c.req.header("cookie"), now());

    app.get("/agreements", async (c) => {
      const session = await ses(c);
      if (!session) return c.json({ error: "sign in required" }, 401);
      const csrf = readCookie(c.req.header("cookie"), CSRF_COOKIE) ?? newCsrfToken();
      c.header("Set-Cookie", `${CSRF_COOKIE}=${csrf}${csrfCookieOpts(8 * 3600)}`);
      const view = await signerView(env, fetcher, now, session.login);
      return c.json({
        bound: { ribose_id_sub: session.sub, github_login: session.login, github_id: session.githubId },
        name: session.name ?? null,
        email: session.email ?? null,
        email_verified: session.emailVerified === true,
        ...view,
      });
    });

    // ---- Verified commit emails (issue #115) ----
    // A contributor commits from addresses GitHub cannot link to their
    // account. The portal proves such an address with a one-time mail
    // loop and records it in the data repo; enforcement then reads an
    // unlinked commit carrying it as that login's commit. The signature
    // stays the coverage — verification only says WHO the commit is.
    app.post("/agreements/emails", async (c) => {
      const session = await ses(c);
      if (!session) return c.json({ error: "sign in required" }, 401);
      const form = await c.req.parseBody();
      if (!csrfOk(c.req.header("cookie"), form["csrf"] as string)) return c.json({ error: "csrf mismatch" }, 403);
      const email = normalizeCommitEmail(String(form["email"] ?? ""));
      if (!email) return c.json({ error: "a bare email address is required" }, 400);

      const db = d1(env);
      if (!db) return c.json({ error: "commit-email verification is unavailable (D1 unconfigured)" }, 503);

      // Repeated request for an address already verified for this login:
      // answer idempotently — no second record, no second mail.
      const api = portalApi(env, fetcher, now);
      const { emails } = await loadSnapshot(
        { listRecords: makeListRecords(api, GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo) },
        kernelEditions(GENERATED_CONFIG),
      );
      const already = emails.some((e) => e.githubLogin.toLowerCase() === session.login.toLowerCase() && e.email.toLowerCase() === email);
      if (already) return c.json({ requested: true, alreadyVerified: true });

      const token = randomToken();
      const issuedAt = new Date(now()).toISOString();
      await createEmailChallenge(db, {
        id: randomToken(),
        tokenHash: await emailChallengeHash(token),
        riboseSub: session.sub,
        login: session.login,
        email,
        createdAt: issuedAt,
        expiresAt: new Date(now() + EMAIL_CHALLENGE_TTL_MS).toISOString(),
      });
      const link = `${portalBase}/api/agreements/emails/verify?t=${encodeURIComponent(token)}`;
      const mail = await sendMail(
        mailDeps(env, GENERATED_CONFIG.coverage.notify.from, false, fetcher),
        email,
        "Verify your commit email for the Ribose CLA",
        [
          `A commit email was added to your Ribose CLA contributor account (@${session.login}).`,
          ``,
          `Verify that you can receive mail at ${email} by opening this one-time link (valid for 24 hours):`,
          link,
          ``,
          `After verification, commits you make with ${email} count as your commits, covered by the agreement you already signed. If you did not ask for this, ignore this message.`,
        ].join("\n"),
      );
      return c.json({ requested: true, delivered: mail.sent, reason: mail.reason ?? null });
    });

    // The mail link lands here. The session must still be the account that
    // asked — otherwise a link could bind a victim's mailbox to another
    // login (identity theft by phishing). One-time and expiring.
    app.get("/agreements/emails/verify", async (c) => {
      const token = c.req.query("t");
      const session = await ses(c);
      if (!session) return c.redirect(`${portalBase}/agreements?commit_email=signin`, 303);
      const db = d1(env);
      if (!db) return c.redirect(`${portalBase}/agreements?commit_email=unavailable`, 303);
      const challenge = token ? await liveEmailChallenge(db, await emailChallengeHash(token), new Date(now()).toISOString()) : undefined;
      if (!challenge || challenge.riboseSub !== session.sub) {
        return c.redirect(`${portalBase}/agreements?commit_email=invalid`, 303);
      }
      if (!(await consumeEmailChallenge(db, challenge.id, new Date(now()).toISOString()))) {
        return c.redirect(`${portalBase}/agreements?commit_email=invalid`, 303);
      }

      const api = portalApi(env, fetcher, now);
      const { emails } = await loadSnapshot(
        { listRecords: makeListRecords(api, GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo) },
        kernelEditions(GENERATED_CONFIG),
      );
      const already = emails.some((e) => e.githubLogin.toLowerCase() === challenge.login.toLowerCase() && e.email.toLowerCase() === challenge.email.toLowerCase());
      if (!already) {
        await appendRecord({ api, installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now }, "email", {
          ribose_id_sub: challenge.riboseSub,
          github_login: challenge.login,
          email: challenge.email,
          verified_at: new Date(now()).toISOString(),
          source: "portal-email-loop",
        });
      }
      // Open pull requests by this login may now read as covered even
      // where the commit line itself stays unlinked: re-check them.
      await enqueueSweepFor(env, [challenge.login]);
      return c.redirect(`${portalBase}/agreements?commit_email=verified`, 303);
    });

    // The exact text of any edition ever deployed, hash-verified before
    // serving, with the hash displayed (docs/design.md §3.10). Public:
    // served above the portal gate so the signing paper renders first.
    const iclaEdition = editionText(GENERATED_CONFIG, "icla", GENERATED_CONFIG.legal.current.icla)!;

    app.post("/icla/sign", async (c) => {
      const session = await ses(c);
      if (!session) return c.json({ error: "sign in required" }, 401);
      const form = await c.req.parseBody();
      if (!csrfOk(c.req.header("cookie"), form["csrf"] as string)) return c.json({ error: "csrf mismatch" }, 403);
      if (form["terms"] !== "on") return c.json({ error: "the CLA terms consent is required" }, 400);
      const pastIncluded = form["past"] === "yes";
      if (!pastIncluded) return c.json({ error: "the past-contributions affirmation is required — the Agreement includes all previous contributions; exclusion is not allowed" }, 400);
      const legalName = String(form["name"] ?? "").trim();
      if (!legalName) return c.json({ error: "your full legal name is required — it is the signature" }, 400);

      // Idempotent by identity (issue #98): a live current-edition ICLA
      // for this login already exists, so the POST is a repeat — return
      // the standing record instead of appending a duplicate. A STALE
      // signature does not block the re-sign.
      const standing = await loadSnapshot(
        { listRecords: makeListRecords(portalApi(env, fetcher, now), GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo) },
        kernelEditions(GENERATED_CONFIG),
      );
      const editions = kernelEditions(GENERATED_CONFIG);
      const existing = standing.snapshot.iclas.find(
        (r) => r.githubLogin.toLowerCase() === session.login.toLowerCase() && r.edition.textSha256 === editions.icla.textSha256,
      );
      if (existing) {
        return c.json({ signed: true, idempotent: true, edition: existing.edition.version });
      }

      const api = portalApi(env, fetcher, now);
      const { path, commitSha } = await appendRecord(
        { api, installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now },
        "icla",
        {
          id: await iclaRecordId(session.login, iclaEdition.sha256, now()),
          ribose_id_sub: session.sub,
          github_login: session.login,
          github_id: session.githubId,
          name: legalName,
          email: (form["email"] as string) || session.email || "",
          email_verified: session.emailVerified === true && ((form["email"] as string) || session.email) === session.email,
          alt_email: (form["alt_email"] as string) || null,
          country: "",
          claEdition: { kind: "icla", version: GENERATED_CONFIG.legal.current.icla, textSha256: iclaEdition.sha256 },
          signed_at: new Date(now()).toISOString(),
          signed_from_ip: c.req.header("cf-connecting-ip") ?? null,
          source: "portal",
          past_contributions_included: pastIncluded,
        },
      );
      await enqueueSweepFor(env, [session.login]);
      return c.json({ signed: true, record: path, commit: commitSha, past_contributions_included: pastIncluded });
    });

    // The must-specify election surface (docs/design.md §3.11): the bot's
    // signed link lands here; only the committer may elect; recording
    // triggers an immediate re-check.
    app.get("/attribute", async (c) => {
      const session = await readSessionCookie(env.OIDC_CLIENT_SECRET!, c.req.header("cookie")?.split(";").find((x) => x.trim().startsWith(`${SESSION_COOKIE}=`))?.split("=").slice(1).join("="), now());
      if (!session) return c.json({ error: "sign in required" }, 401);
      const tokenData = await readAttributionToken(env.OIDC_CLIENT_SECRET!, c.req.query("t"), now());
      if (!tokenData) return c.json({ error: "invalid or expired attribution link" }, 400);
      if (session.login !== tokenData.login.toLowerCase()) return c.json({ error: "only the committer may elect" }, 403);
      const chosen = tokenData.options.find((o) => optionKey(o) === c.req.query("pick"));
      if (!chosen) return c.json({ error: "pick is not among the offered agreements" }, 400);

      const api = new GithubApi({ fetcher, now, appId: env.GITHUB_APP_ID ?? "", privateKeyPem: (env.APP_PRIVATE_KEY ?? "").replaceAll("\\n", "\n"), tokenCache: TOKEN_CACHE, etagCache: ETAG_CACHE });
      await appendRecord(
        { api, installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now },
        "attribution",
        { id: randomToken(), repo: tokenData.repo, pr: tokenData.pr, login: session.login, agreement: chosen, recorded_at: new Date(now()).toISOString() },
      );
      const sha = await fetchPrHeadSha(api, tokenData.installationId, tokenData.repo, tokenData.pr);
      // The comment-command join boundary (issue #57): the handler
      // stays D1/mail-free; the app owns the queue and the PoC notify.
      const deps: EnforcementDeps = {
        api,
        config: GENERATED_CONFIG,
        attributionSecret: env.OIDC_CLIENT_SECRET,
        requestJoin: async (oclaId, login) => {
          const db = d1(env);
          if (!db) return { requested: false };
          if (await hasPendingRequest(db, oclaId, login)) return { requested: false };
          await requestJoin(db, {
            id: randomToken(),
            oclaId,
            login,
            riboseSub: "",
            email: null,
            requestedAt: new Date(now()).toISOString(),
          });
          const loaded = await loadSnapshot(
            { listRecords: makeListRecords(api, GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo) },
            kernelEditions(GENERATED_CONFIG),
          );
          const ocla = loaded.snapshot.oclas.find((o) => o.id === oclaId);
          const pocEmail = ocla ? loaded.oclaPocs[ocla.id] : undefined;
          const pending = db ? await pendingRequests(db, oclaId) : [];
          const digest = pending.length >= GENERATED_CONFIG.coverage.notify.digestThreshold;
          if (ocla && pocEmail) {
            await sendMail(
              mailDeps(env, GENERATED_CONFIG.coverage.notify.from, digest, fetcher),
              pocEmail,
              `CLA join request for ${ocla.orgSlug}`,
              `@${login} requests Schedule-A coverage under your Organization CLA (via a pull-request comment). Approve or reject at ${portalBase}/admin-orgs/${ocla.orgSlug}.`,
            );
          }
          return { requested: true };
        },
      };
      await evaluatePullRequest(deps, { installationId: tokenData.installationId, repoFullName: tokenData.repo, prNumber: tokenData.pr, headSha: sha });
      await enqueueSweepFor(env, [session.login]);
      return c.json({ recorded: true, agreement: chosen });
    });

    // The comment-command completion surface (docs/design.md §3.12): the
    // bot's signed link proves the handle; if the browser session doesn't
    // match, the user re-proves it through the dual flow, then lands on
    // the ICLA form.
    app.get("/icla/complete", async (c) => {
      const tokenData = await readCompletionToken(env.OIDC_CLIENT_SECRET!, c.req.query("t"), now());
      if (!tokenData) return c.json({ error: "invalid or expired completion link" }, 400);
      const session = await ses(c);
      if (session && session.login === tokenData.login) return c.redirect(`${portalBase}/icla`);
      // The paper comes BEFORE the handoff (SOTA: frame the document
      // first): land on /icla — the agreement renders pre-sign-in — and
      // carry the completion binding as sign-in query params (cookie-free:
      // Safari purges cookie jars on bounce-shaped callbacks), where the
      // sign-in envelope picks them up.
      return c.redirect(`${portalBase}/icla?next=/icla&tlogin=${encodeURIComponent(tokenData.login)}`);
    });

    // ---- OCLA self-service + PoC console (docs/design.md §4, issue #7) ----

    const slugify = (name: string): string =>
      name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const domainOf = (email: string | undefined): string | undefined =>
      email?.includes("@") ? email.split("@")[1]!.toLowerCase() : undefined;
    const rowKey = (l: string): string => l.trim().toLowerCase();

    // role check: the session subject holds a live org_admin grant for this ocla
    const orgAdminOf = async (oclaId: string, sub: string) => {
      const { roles } = await loadSnapshot(
        { listRecords: makeListRecords(portalApi(env, fetcher, now), GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo) },
        kernelEditions(GENERATED_CONFIG),
      );
      return roles.some((r) => r.oclaId === oclaId && r.riboseSub === sub);
    };

    app.post("/sign-ocla", async (c) => {
      const session = await ses(c);
      if (!session) return c.json({ error: "sign in required" }, 401);
      const form = await c.req.parseBody();
      if (!csrfOk(c.req.header("cookie"), form["csrf"] as string)) return c.json({ error: "csrf mismatch" }, 403);
      if (form["terms"] !== "on") return c.json({ error: "the OCLA terms consent is required" }, 400);
      const pastIncluded = form["past"] === "yes";

      const orgName = String(form["org_name"] ?? "").trim();
      const domains = String(form["domains"] ?? "").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
      const signatoryEmail = String(form["signatory_email"] ?? "").trim();
      const pocEmail = String(form["poc_email"] ?? "").trim();
      const scheduleLines = String(form["schedule_a"] ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
      if (!orgName || domains.length === 0) return c.json({ error: "org name and at least one email domain are required" }, 400);
      const signatoryName = String(form["signatory_name"] ?? "").trim();
      if (!signatoryName) return c.json({ error: "the signatory's full legal name is required — it is the signature" }, 400);

      // the integrity gate: the signatory's VERIFIED mailbox on a declared domain
      if (!session.emailVerified || !session.email || !domains.includes(domainOf(session.email) ?? "")) {
        return c.json({ error: "the signatory must hold a VERIFIED mailbox on a declared company domain — verify such an email on your identity account first" }, 403);
      }
      if (!domains.includes(domainOf(signatoryEmail) ?? "") || !domains.includes(domainOf(pocEmail) ?? "")) {
        return c.json({ error: "signatory and PoC emails must be on declared company domains" }, 400);
      }

      const api = portalApi(env, fetcher, now);
      const covered: Array<{ githubLogin: string; githubId: number; email: string | null; name: string; title: string }> = [];
      for (const line of scheduleLines) {
        const [loginRaw, name = "", emailRaw = "", title = ""] = line.split("|").map((p) => p.trim());
        if (!loginRaw) continue;
        const res = await api.request(GENERATED_CONFIG.github.dataInstallationId, "GET", `/users/${encodeURIComponent(loginRaw)}`);
        if (res.status !== 200) return c.json({ error: `Schedule A: GitHub username "${loginRaw}" does not resolve` }, 400);
        const u = JSON.parse(res.body) as { login: string; id: number };
        covered.push({ githubLogin: u.login.toLowerCase(), githubId: u.id, email: emailRaw || null, name, title });
      }

      const { snapshot } = await loadSnapshot(
        { listRecords: makeListRecords(api, GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo) },
        kernelEditions(GENERATED_CONFIG),
      );
      const slug = slugify(orgName);
      const edition = editionText(GENERATED_CONFIG, "ocla", GENERATED_CONFIG.legal.current.ocla)!;
      // A superseded OCLA is replaced by a NEW record on the current edition
      // (issue #123): the old instrument is append-only and never rewritten.
      // Only a live instrument for the slug makes this a duplicate — staff
      // merges two live instruments; a re-execution is self-service.
      const live = snapshot.oclas.find((o) => o.orgSlug === slug && o.edition.textSha256 === edition.sha256);
      if (live) {
        return c.json({ error: `an organization with slug "${slug}" already holds a live OCLA — duplicates are merged by staff` }, 400);
      }

      const oclaId = randomToken();
      await appendRecord({ api, installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now }, "ocla", {
        id: oclaId,
        orgSlug: slug,
        claEdition: { kind: "ocla", version: GENERATED_CONFIG.legal.current.ocla, textSha256: edition.sha256 },
        covered: covered.map((r) => ({ githubLogin: r.githubLogin, email: r.email, githubId: r.githubId, name: r.name, title: r.title })),
        signatory: { name: signatoryName, email: signatoryEmail, title: String(form["signatory_title"] ?? ""), githubLogin: String(form["signatory_github"] ?? "") || null },
        poc: { name: String(form["poc_name"] ?? ""), email: pocEmail, phone: String(form["poc_phone"] ?? "") || null },
        domains,
        pastContributionsIncluded: pastIncluded,
        signedAt: new Date(now()).toISOString(),
        source: "portal",
        riboseIdSub: session.sub,
      });
      await enqueueSweepFor(env, covered.map((r) => r.githubLogin));
      const enrollToken = await signEnrollmentToken(env.OIDC_CLIENT_SECRET!, oclaId, pocEmail, now());
      for (const to of [signatoryEmail, pocEmail]) {
        await sendMail(
          mailDeps(env, GENERATED_CONFIG.coverage.notify.from, false, fetcher),
          to,
          `Organization CLA executed for ${orgName}`,
          `The Software Grant and Organization CLA v${GENERATED_CONFIG.legal.current.ocla} for ${orgName} was executed by ${session.login} (sha256 ${edition.sha256}). Schedule A lists ${covered.length} designated employees. You will receive a Point-of-Contact enrollment link separately.`,
        );
      }
      return c.json({ signed: true, oclaId, orgSlug: slug, coveredCount: covered.length, pocEnrollmentUrl: `${portalBase}/enroll?t=${enrollToken}` });
    });

    // PoC enrollment: the invited email must be VERIFIED on the claimant's identity account
    app.get("/enroll", async (c) => {
      const session = await ses(c);
      if (!session) return c.json({ error: "sign in required" }, 401);
      const t = await readEnrollmentToken(env.OIDC_CLIENT_SECRET!, c.req.query("t"), now());
      if (!t) return c.json({ error: "invalid or expired enrollment link" }, 400);
      if (!session.emailVerified || (session.email ?? "").toLowerCase() !== t.email) {
        return c.json({ error: `enrollment requires a VERIFIED identity account for ${t.email}` }, 403);
      }
      const api = portalApi(env, fetcher, now);
      await appendRecord({ api, installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now }, "role", {
        id: randomToken(),
        role: "org_admin",
        oclaId: t.oclaId,
        riboseSub: session.sub,
        githubLogin: session.login,
        granted_at: new Date(now()).toISOString(),
        source: "enrollment",
      });
      return c.json({ enrolled: true, oclaId: t.oclaId });
    });

    // PRIVACY (owner decision 2026-11-13): signers and covered orgs are
    // NOT enumerable. There is no org-list endpoint — an employee joins
    // by the exact slug their PoC shares; existence reveals itself only
    // to someone who already knows the name.
    app.post("/organizations/:slug/join", async (c) => {
      const session = await ses(c);
      if (!session) return c.json({ error: "sign in required" }, 401);
      const db = d1(env);
      if (!db) return c.json({ error: "join queue unavailable (D1 unconfigured)" }, 503);
      const loaded = await loadSnapshot(
        { listRecords: makeListRecords(portalApi(env, fetcher, now), GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo) },
        kernelEditions(GENERATED_CONFIG),
      );
      const snapshot = loaded.snapshot;
      const editions = kernelEditions(GENERATED_CONFIG);
      const ocla = oclaForSlug(snapshot.oclas, c.req.param("slug"), editions.ocla.textSha256);
      if (!ocla) return c.json({ error: "no such organization" }, 404);
      if (ocla.edition.textSha256 !== editions.ocla.textSha256) {
        return c.json({ error: "this organization's OCLA is stale (re-sign pending) — join requests are paused" }, 409);
      }
      if (await hasPendingRequest(db, ocla.id, session.login)) return c.json({ error: "you already have a pending request" }, 409);
      await requestJoin(db, {
        id: randomToken(),
        oclaId: ocla.id,
        login: session.login,
        riboseSub: session.sub,
        email: session.email ?? null,
        requestedAt: new Date(now()).toISOString(),
      });
      const pending = await pendingRequests(db, ocla.id);
      const digest = pending.length >= GENERATED_CONFIG.coverage.notify.digestThreshold;
      const pocEmail = loaded.oclaPocs[ocla.id];
      const mail = pocEmail
        ? await sendMail(
            mailDeps(env, GENERATED_CONFIG.coverage.notify.from, digest, fetcher),
            pocEmail,
            `CLA join request for ${ocla.orgSlug}`,
            `${session.login} (${session.email ?? "no email"}) requests Schedule-A coverage under your Organization CLA. Approve or reject at ${portalBase}/admin-orgs/${ocla.orgSlug}.`,
          )
        : { sent: false };
      return c.json({ requested: true, org: ocla.orgSlug, notified: mail.sent });
    });

    const adminOf = async (c: { req: { param: (k: string) => string; header: (h: string) => string | undefined } }) => {
      const session = await ses(c);
      if (!session) return { error: "sign in required" as const, status: 401 as const };
      const loaded = await loadSnapshot(
        { listRecords: makeListRecords(portalApi(env, fetcher, now), GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo) },
        kernelEditions(GENERATED_CONFIG),
      );
      const { snapshot, roles } = loaded;
      // Roles are on the ORGANIZATION, not on one instrument: a re-execution
      // writes a new record with a new id (issue #123), and it must not lock
      // the organization's existing admins out of their own console — grants
      // never auto-terminate. The lookup itself still reads the live record.
      const named = c.req.param("slug").toLowerCase();
      const records = snapshot.oclas.filter((o) => o.orgSlug.toLowerCase() === named);
      const ocla = oclaForSlug(records, named, kernelEditions(GENERATED_CONFIG).ocla.textSha256);
      if (!ocla) return { error: "no such organization" as const, status: 404 as const };
      const admin = roles.some((r) => r.riboseSub === session.sub && records.some((o) => o.id === r.oclaId));
      if (!admin) {
        return { error: "org admin role required" as const, status: 403 as const };
      }
      return { session, snapshot, roles, mods: loaded.mods, ocla };
    };

    // ---- the Ribose internal roster (issue #62): a management view,
    // never a coverage path. Manager-gated; mutations audited. ----
    const rosterManagerOf = (login: string): boolean =>
      (GENERATED_CONFIG.instance.rosterManagers ?? []).includes(login.toLowerCase());

    app.get("/roster", async (c) => {
      const session = await ses(c);
      if (!session) return c.json({ error: "sign in required" }, 401);
      if (!rosterManagerOf(session.login)) return c.json({ error: "roster manager role required" }, 403);
      const loaded = await loadSnapshot(
        { listRecords: makeListRecords(portalApi(env, fetcher, now), GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo) },
        kernelEditions(GENERATED_CONFIG),
      );
      const currentSha = kernelEditions(GENERATED_CONFIG).icla.textSha256;
      // The registry is static config and it IS coverage (issue #100): a
      // roster member bound to an existing Ribose agreement is never
      // expected to sign, so the view must not read them outstanding.
      const registry = (GENERATED_CONFIG.instance.separateAgreement?.logins ?? []).map((l) => l.toLowerCase());
      const members = (GENERATED_CONFIG.roster?.members ?? []).map((m) => {
        const login = m.login.toLowerCase();
        const linked = loaded.links.some((l) => l.githubLogin.toLowerCase() === login);
        const signedIcla = loaded.snapshot.iclas.filter((r) => r.githubLogin.toLowerCase() === login).sort((a, b) => (a.edition.textSha256 === currentSha ? -1 : b.edition.textSha256 === currentSha ? 1 : 0))[0];
        const state = registry.includes(login)
          ? "separate-agreement"
          : signedIcla
            ? signedIcla.edition.textSha256 === currentSha
              ? "signed"
              : "stale"
            : "outstanding";
        return { ...m, login, linked, covered: state !== "outstanding", state, edition: signedIcla?.edition.version ?? null };
      });
      return c.json({
        managers: GENERATED_CONFIG.instance.rosterManagers ?? [],
        members,
      });
    });

    // The roster is STATIC policy (instance config): membership changes
    // are deliberate PRs to the config repo, never runtime writes. The
    // view above adds the live state; governance lives in git.

    app.get("/admin-orgs", async (c) => {
      const session = await ses(c);
      if (!session) return c.json({ error: "sign in required" }, 401);
      const { snapshot, roles } = await loadSnapshot(
        { listRecords: makeListRecords(portalApi(env, fetcher, now), GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo) },
        kernelEditions(GENERATED_CONFIG),
      );
      const mine = roles.filter((r) => r.riboseSub === session.sub).map((r) => r.oclaId);
      // Same organization-level rule as adminOf: a slug the session holds a
      // role for stays listed, shown by its LIVE record, across a
      // re-execution (issue #123).
      const editions = kernelEditions(GENERATED_CONFIG);
      const slugs = [...new Set(snapshot.oclas.filter((o) => mine.includes(o.id)).map((o) => o.orgSlug))];
      return c.json({
        organizations: slugs
          .map((slug) => oclaForSlug(snapshot.oclas, slug, editions.ocla.textSha256))
          .filter((o): o is NonNullable<typeof o> => Boolean(o))
          .map((o) => ({ slug: o.orgSlug })),
      });
    });

    app.get("/admin-orgs/:slug", async (c) => {
      const auth = await adminOf(c);
      if ("error" in auth) return c.json({ error: auth.error }, auth.status);
      const db = d1(env);
      const pending = db ? await pendingRequests(db, auth.ocla.id) : [];
      return c.json({
        org: {
          id: auth.ocla.id,
          slug: auth.ocla.orgSlug,
          edition: auth.ocla.edition,
          // The console's own stranded-state signal (issue #123): after an
          // edition flip the organization's coverage is dead until its
          // signatory re-executes, and the PoC is the actor who must act.
          current: auth.ocla.edition.textSha256 === kernelEditions(GENERATED_CONFIG).ocla.textSha256,
        },
        effectiveScheduleA: auth.ocla.covered,
        mods: auth.mods.filter((m) => m.oclaId === auth.ocla.id),
        pendingJoinRequests: pending,
      });
    });

    app.post("/admin-orgs/:slug/decide", async (c) => {
      const auth = await adminOf(c);
      if ("error" in auth) return c.json({ error: auth.error }, auth.status);
      const db = d1(env);
      if (!db) return c.json({ error: "join queue unavailable" }, 503);
      const form = await c.req.parseBody();
      if (!csrfOk(c.req.header("cookie"), form["csrf"] as string)) return c.json({ error: "csrf mismatch" }, 403);
      const id = String(form["request_id"] ?? "");
      const decision = form["decision"] === "approve" ? "approved" : form["decision"] === "reject" ? "rejected" : null;
      if (!decision) return c.json({ error: "decision must be approve/reject" }, 400);

      let requesterEmail: string | undefined;
      let approvedLogin: string | undefined;
      if (decision === "approved") {
        const pending = await pendingRequests(db, auth.ocla.id);
        const req = pending.find((r) => r.id === id);
        if (!req) return c.json({ error: "no such pending request" }, 404);
        requesterEmail = req.email ?? undefined;
        approvedLogin = req.login;
        // the LEGAL outcome: an append-only Schedule-A addition, actor recorded
        await appendRecord({ api: portalApi(env, fetcher, now), installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now }, "ocla-mod", {
          id: randomToken(),
          oclaId: auth.ocla.id,
          add: [{ githubLogin: req.login, email: req.email, name: req.riboseSub, title: "joined via PoC approval" }],
          recordedAt: new Date(now()).toISOString(),
          actorRiboseSub: auth.session.sub,
          reason: "join-request approval",
        });
      } else {
        const pending = await pendingRequests(db, auth.ocla.id);
        requesterEmail = pending.find((r) => r.id === id)?.email ?? undefined;
      }
      const ok = await decideRequest(db, id, decision, auth.session.sub, new Date(now()).toISOString());
      if (decision === "approved" && approvedLogin) await enqueueSweepFor(env, [approvedLogin]);
      if (requesterEmail) {
        await sendMail(
          mailDeps(env, GENERATED_CONFIG.coverage.notify.from, false, fetcher),
          requesterEmail,
          `Your CLA coverage request was ${decision}`,
          decision === "approved"
            ? `Your request for Schedule-A coverage under ${auth.ocla.orgSlug}'s Organization CLA was APPROVED. Future contributions are covered from now on.`
            : `Your request for Schedule-A coverage under ${auth.ocla.orgSlug}'s Organization CLA was rejected by the organization's Point of Contact.`,
        );
      }
      return c.json({ decided: decision, applied: ok });
    });

    app.post("/admin-orgs/:slug/add", async (c) => {
      const auth = await adminOf(c);
      if ("error" in auth) return c.json({ error: auth.error }, auth.status);
      const form = await c.req.parseBody();
      if (!csrfOk(c.req.header("cookie"), form["csrf"] as string)) return c.json({ error: "csrf mismatch" }, 403);
      const login = String(form["login"] ?? "").trim();
      if (!login) return c.json({ error: "login required" }, 400);
      const api = portalApi(env, fetcher, now);
      const res = await api.request(GENERATED_CONFIG.github.dataInstallationId, "GET", `/users/${encodeURIComponent(login)}`);
      if (res.status !== 200) return c.json({ error: `GitHub username "${login}" does not resolve` }, 400);
      const u = JSON.parse(res.body) as { login: string; id: number };
      await appendRecord({ api, installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now }, "ocla-mod", {
        id: randomToken(),
        oclaId: auth.ocla.id,
        add: [{ githubLogin: u.login.toLowerCase(), githubId: u.id, email: (form["email"] as string) || null, name: (form["name"] as string) || "", title: (form["title"] as string) || "" }],
        recordedAt: new Date(now()).toISOString(),
        actorRiboseSub: auth.session.sub,
        reason: "direct add by PoC",
      });
      await enqueueSweepFor(env, [u.login.toLowerCase()]);
      return c.json({ added: u.login.toLowerCase() });
    });

    app.post("/admin-orgs/:slug/remove", async (c) => {
      const auth = await adminOf(c);
      if ("error" in auth) return c.json({ error: auth.error }, auth.status);
      const form = await c.req.parseBody();
      if (!csrfOk(c.req.header("cookie"), form["csrf"] as string)) return c.json({ error: "csrf mismatch" }, 403);
      const login = String(form["login"] ?? "").trim().toLowerCase();
      if (!login) return c.json({ error: "login required" }, 400);
      if (!auth.ocla.covered.some((row) => rowKey(row.githubLogin) === login)) return c.json({ error: "that login is not on the Schedule A" }, 404);
      await appendRecord({ api: portalApi(env, fetcher, now), installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now }, "ocla-mod", {
        id: randomToken(),
        oclaId: auth.ocla.id,
        removeLogins: [login],
        recordedAt: new Date(now()).toISOString(),
        actorRiboseSub: auth.session.sub,
        reason: "removed by PoC",
      });
      return c.json({ removed: login });
    });

    app.post("/signout", async (c) => {
      const cookieHeader = c.req.header("cookie") ?? "";
      const readCookie = (name: string) => cookieHeader.split(";").find((x) => x.trim().startsWith(`${name}=`))?.split("=").slice(1).join("=");
      const session = await readSessionCookie(env.OIDC_CLIENT_SECRET!, readCookie(SESSION_COOKIE), now());
      if (!session) return c.json({ error: "no session" }, 401);
      c.header("Set-Cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0`);
      c.header("Set-Cookie", `${CSRF_COOKIE}=; Path=/; HttpOnly; Max-Age=0`);
      return c.json({ ok: true });
    });
  }

  // ---- Staff console (fail-closed: no ops token -> does not exist) ----
  // Remedies and legacy import ONLY — onboarding is self-service; the
  // console never gates it. Every action audits to D1.
  if (env.OPS_TOKEN) {
    const opsGuard = (c: { req: { header: (h: string) => string | undefined } }) => c.req.header("authorization") === `Bearer ${env.OPS_TOKEN}`;
    const ops = async (c: { req: { header: (h: string) => string | undefined } }, action: string, target: string, detail?: string) =>
      audit(d1(env), { actor: "ops", action, target, detail, at: new Date(now()).toISOString(), id: randomToken() });
    const opsForm = async (c: { req: { json: () => Promise<unknown>; parseBody: () => Promise<Record<string, unknown>>; header: (h: string) => string | undefined } }) => {
      const ct = c.req.header("content-type") ?? "";
      return ct.includes("json") ? await c.req.json().catch(() => ({})) : Object.fromEntries((await c.req.parseBody().catch(() => ({}))) as never);
    };

    app.post("/admin/void", async (c) => {
      if (!opsGuard(c)) return c.json({ error: "forbidden" }, 403);
      const body = (await opsForm(c)) as Record<string, unknown>;
      const targetId = String(body["target_id"] ?? "");
      const reason = String(body["reason"] ?? "");
      if (!targetId || !reason) return c.json({ error: "target_id and reason are required" }, 400);
      const api = portalApi(env, fetcher, now);
      const { path } = await appendRecord({ api, installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now }, "revocation", {
        id: randomToken(),
        target: { id: targetId },
        reason,
        by: "ops",
        at: new Date(now()).toISOString(),
      });
      await ops(c, "void", targetId, reason);
      // Coverage changed for every login the voided record touched:
      // an ICLA's signer, or an OCLA's whole Schedule A.
      const affected = await loadSnapshot(
        { listRecords: makeListRecords(api, GENERATED_CONFIG.github.dataInstallationId, GENERATED_CONFIG.github.dataRepo) },
        kernelEditions(GENERATED_CONFIG),
      );
      const hit = affected.snapshot.iclas.find((r) => r.id === targetId);
      await enqueueSweepFor(env, hit ? [hit.githubLogin] : affected.snapshot.oclas.filter((o) => o.id === targetId).flatMap((o) => o.covered.map((r) => r.githubLogin)));
      return c.json({ voided: targetId, record: path });
    });

    app.post("/admin/evaluate", async (c) => {
      if (!opsGuard(c)) return c.json({ error: "forbidden" }, 403);
      const body = (await opsForm(c)) as Record<string, unknown>;
      const repo = String(body["repo"] ?? "").trim();
      const pr = Number(body["pr"]);
      if (!/^[^/\s]+\/[^/\s]+$/.test(repo) || !Number.isInteger(pr) || pr <= 0) {
        return c.json({ error: "repo (owner/name) and pr are required" }, 400);
      }
      const api = portalApi(env, fetcher, now);

      // The default contract: resolve the installation, read the PR
      // (or take an explicit head_sha), evaluate, report the verdict.
      if (body["probe"] !== true) {
        const inst = await api.appRequest("GET", `/repos/${repo}/installation`);
        if (inst.status !== 200) return c.json({ error: `the app is not installed on ${repo} (${inst.status})` }, 400);
        const installationId = (JSON.parse(inst.body) as { id?: number }).id;
        if (!installationId) return c.json({ error: "installation lookup returned no id" }, 400);
        let headSha = typeof body["head_sha"] === "string" ? (body["head_sha"] as string) : undefined;
        if (!headSha) {
          const prRes = await api.request(installationId, "GET", `/repos/${repo}/pulls/${pr}`);
          if (prRes.status !== 200) return c.json({ error: `pull request lookup failed (${prRes.status})` }, 400);
          headSha = (JSON.parse(prRes.body) as { head?: { sha?: string } }).head?.sha;
        }
        if (!headSha) return c.json({ error: "the pull request has no head sha" }, 400);
        const r = await evaluatePullRequest({ api, config: GENERATED_CONFIG, attributionSecret: env.OIDC_CLIENT_SECRET }, { installationId, repoFullName: repo, prNumber: pr, headSha });
        await ops(c, "evaluate", `${repo}#${pr}`, r.outcome);
        return c.json({ ok: true, ...r });
      }

      // probe:true — the per-step platform report for advisory forks.
      // Each boundary is a named step with the exact endpoint and HTTP
      // status, so ONE call shows which wall the platform raised.
      // Diagnostic semantics: a failed step is REPORTED (ok:false,
      // steps), never thrown into an opaque 500 — and never papered
      // over: no step fakes a pass, the probe is conclusion "neutral",
      // the verdict run carries the kernel's honest outcome.
      const steps: Array<Record<string, unknown>> = [];

      // An explicit installation_id skips the App-JWT lookup: the one
      // untested path for temporary private forks (advisories), where
      // GET /repos/{fork}/installation 404s — but the PARENT org's
      // installation token may still reach the fork. The operator
      // supplies the parent installation's id (config records them).
      const override = Number(body["installation_id"]);
      const inst = await api.appRequest("GET", `/repos/${repo}/installation`);
      const lookedUp = inst.status === 200 ? (JSON.parse(inst.body) as { id?: number }).id : undefined;
      const installationId = Number.isInteger(override) && override > 0 ? override : lookedUp;
      steps.push({
        step: "installation",
        endpoint: `GET /repos/${repo}/installation`,
        status: inst.status,
        ok: installationId !== undefined,
        ...(installationId !== undefined ? { installation_id: installationId, ...(lookedUp === undefined ? { note: "lookup refused; using the operator-supplied parent installation" } : {}) } : {}),
      });
      if (installationId === undefined) {
        await ops(c, "evaluate", `${repo}#${pr}`, `probe: installation lookup failed (${inst.status})`);
        return c.json({ ok: false, steps, error: `installation lookup failed (${inst.status})` });
      }

      const prRes = await api.request(installationId, "GET", `/repos/${repo}/pulls/${pr}`);
      const headSha = prRes.status === 200 ? (JSON.parse(prRes.body) as { head?: { sha?: string } }).head?.sha : undefined;
      steps.push({ step: "pull", endpoint: `GET /repos/${repo}/pulls/${pr}`, status: prRes.status, ok: prRes.status === 200 && typeof headSha === "string", ...(typeof headSha === "string" ? { head_sha: headSha } : {}) });
      if (typeof headSha !== "string") {
        await ops(c, "evaluate", `${repo}#${pr}`, `probe: pull lookup failed (${prRes.status})`);
        return c.json({ ok: false, steps, error: `pull request lookup failed (${prRes.status})` });
      }

      // The decisive wall: can THIS installation create a check run on
      // THIS repo at all? A NEUTRAL probe under the required name — it
      // carries no verdict and satisfies nothing by itself.
      const probe = await api.request(installationId, "POST", `/repos/${repo}/check-runs`, {
        body: {
          name: CHECK_NAME,
          head_sha: headSha,
          status: "completed",
          conclusion: "neutral",
          output: { title: `CLA (${CHECK_NAME})`, summary: "Ops evaluation probe (POST /admin/evaluate); the verdict follows in its own run." },
        },
      });
      steps.push({
        step: "check-run-probe",
        endpoint: `POST /repos/${repo}/check-runs`,
        status: probe.status,
        ok: probe.status === 201,
        ...(probe.status !== 201 ? { note: "platform refused check-run creation — this is the wall; the App cannot satisfy the required check here, escalate to GitHub Support with this report" } : {}),
      });

      let outcome: string | undefined;
      let handled = false;
      if (steps[steps.length - 1]!.ok === true) {
        try {
          const r = await evaluatePullRequest({ api, config: GENERATED_CONFIG, attributionSecret: env.OIDC_CLIENT_SECRET }, { installationId, repoFullName: repo, prNumber: pr, headSha });
          outcome = r.outcome;
          handled = r.handled;
        } catch (e) {
          outcome = `evaluation failed: ${(e as Error).message}`;
        }
      }
      steps.push({ step: "evaluate", ok: handled, outcome });

      const ok = steps.every((s) => s.ok === true);
      await ops(c, "evaluate", `${repo}#${pr}`, `probe ok=${ok} outcome=${outcome ?? "probe-failed"}`);
      return c.json({ ok, steps, ...(outcome !== undefined ? { outcome } : {}) });
    });

    app.post("/admin/msa-sync-queue", async (c) => {
      if (!opsGuard(c)) return c.json({ error: "forbidden" }, 403);
      // The registry is STATIC config: after a deploy that changed it,
      // this one call re-propagates the wording by enqueueing the
      // compiled list for the write-back sweep (idempotent).
      const logins = GENERATED_CONFIG.instance.separateAgreement?.logins ?? [];
      await enqueueSweepFor(env, logins);
      await ops(c, "msa-sync-queue", "separate-agreement registry", `logins=${logins.length}`);
      return c.json({ queued: logins.length });
    });

    app.post("/admin/sweep", async (c) => {
      if (!opsGuard(c)) return c.json({ error: "forbidden" }, 403);
      const r = await drainSweepStep(env, fetcher);
      await ops(c, "sweep", r.drained ?? "queue-empty", `evaluated=${r.evaluated?.length ?? 0} failed=${r.failed?.length ?? 0} done=${r.done === true}`);
      return c.json(r);
    });

    app.post("/admin/preregister", async (c) => {
      if (!opsGuard(c)) return c.json({ error: "forbidden" }, 403);
      const body = (await opsForm(c)) as Record<string, unknown>;
      const inst = Number(body["installation_id"]);
      if (!Number.isInteger(inst) || inst <= 0) return c.json({ error: "installation_id is required" }, 400);
      const chunk = Math.min(Math.max(Number(body["limit"] ?? PRE_REGISTER_BATCH) || PRE_REGISTER_BATCH, 1), 100);
      const cur = (body["cursor"] ?? {}) as Record<string, unknown>;
      const cursor = { page: Math.max(Number(cur["page"] ?? 1) || 1, 1), offset: Math.max(Number(cur["offset"] ?? 0) || 0, 0) };
      // Coverage remedy for orgs too large for one webhook delivery: one
      // bounded step per call; feed `next` back until it is null.
      const r = await preRegisterInstallation({ api: portalApi(env, fetcher, now), config: GENERATED_CONFIG }, inst, cursor, chunk);
      await ops(c, "preregister", String(inst), `page=${cursor.page} offset=${cursor.offset} done=${r.done.length} failed=${r.failed.length} next=${r.next ? "yes" : "no"}`);
      return c.json(r);
    });

    // The repo-centric coverage report (issue #88): repos x people x
    // state, one bounded step per call, cursor-persisting. Read-only.
    // Webhook liveness (riboseinc/cla#143 follow-up): per-org last
    // PR-event times from the open_prs index. A starving org is a
    // delivery outage, not a quiet day — drill down with ?org=slug
    // for the per-repo breakdown. Read-only.
    app.get("/admin/webhook-health", async (c) => {
      if (!opsGuard(c)) return c.json({ error: "forbidden" }, 403);
      const db = d1(env);
      if (!db) return c.json({ error: "webhook health is unavailable (D1 unconfigured)" }, 503);
      const org = c.req.query("org");
      if (org !== undefined && org !== "") {
        if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(org)) return c.json({ error: "org must be a plain org slug" }, 400);
        const repos = await webhookHealthByRepo(db, org);
        return c.json({ org: org.toLowerCase(), repos });
      }
      return c.json({ orgs: await webhookHealthByOrg(db) });
    });

    app.get("/admin/repos-coverage", async (c) => {
      if (!opsGuard(c)) return c.json({ error: "forbidden" }, 403);
      const inst = Number(c.req.query("installation_id"));
      if (!Number.isInteger(inst) || inst <= 0) return c.json({ error: "installation_id is required" }, 400);
      const clamp = (v: string | undefined, lo: number, hi: number, dflt: number) => {
        const n = Number(v ?? dflt);
        return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), lo), hi) : dflt;
      };
      const chunk = clamp(c.req.query("limit"), 1, 50, DEFAULT_REPOS_PER_STEP);
      const window = clamp(c.req.query("window"), 1, 100, DEFAULT_COMMIT_WINDOW);
      const cursor = { page: clamp(c.req.query("page"), 1, 100000, 1), offset: clamp(c.req.query("offset"), 0, 100000, 0) };
      const report = await repoCoverageStep({ api: portalApi(env, fetcher, now), config: GENERATED_CONFIG }, inst, cursor, chunk, window);
      return c.json(report);
    });

    app.post("/admin/backfill-ocla", async (c) => {
      if (!opsGuard(c)) return c.json({ error: "forbidden" }, 403);
      const body = (await opsForm(c)) as Record<string, unknown>;
      const evidence = body["evidence"] as { path?: string; sha256?: string } | undefined;
      if (!evidence?.path || !evidence?.sha256) return c.json({ error: "evidence pointer (path + sha256) is required" }, 400);
      // fail-closed: the scan must exist in the offline repo and hash-match
      const ev = await verifyEvidence({ readOffline: async (p) => {
        const api = portalApi(env, fetcher, now);
        const res = await api.request(GENERATED_CONFIG.github.dataInstallationId, "GET", `/repos/${GENERATED_CONFIG.github.offlineRepo}/contents/${p}`);
        if (res.status !== 200) return undefined;
        const doc = JSON.parse(res.body) as { content?: string; encoding?: string };
        return doc.encoding === "base64" ? Buffer.from(doc.content ?? "", "base64").toString("utf8") : (doc.content ?? "");
      } }, { repo: GENERATED_CONFIG.github.offlineRepo, path: evidence.path, sha256: evidence.sha256 });
      if (!ev.valid) return c.json({ error: ev.reason }, 400);

      const orgSlug = String(body["org_slug"] ?? "").trim();
      const covered = Array.isArray(body["covered"]) ? (body["covered"] as Array<Record<string, unknown>>) : [];
      if (!orgSlug || covered.length === 0) return c.json({ error: "org_slug and covered[] are required" }, 400);
      const oclaVersion = String(body["ocla_version"] ?? GENERATED_CONFIG.legal.current.ocla);
      const edition = editionText(GENERATED_CONFIG, "ocla", oclaVersion);
      if (!edition) return c.json({ error: "unknown ocla edition" }, 400);
      const api = portalApi(env, fetcher, now);
      const oclaId = randomToken();
      const { path } = await appendRecord({ api, installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now }, "ocla", {
        id: oclaId,
        orgSlug,
        claEdition: { kind: "ocla", version: oclaVersion, textSha256: edition.sha256 },
        covered: covered.map((r) => ({ githubLogin: String(r["githubLogin"] ?? "").toLowerCase(), email: (r["email"] as string) ?? null, name: (r["name"] as string) ?? "", title: (r["title"] as string) ?? "" })),
        signatory: (body["signatory"] ?? {}) as Record<string, unknown>,
        poc: (body["poc"] ?? {}) as Record<string, unknown>,
        domains: Array.isArray(body["domains"]) ? body["domains"] : [],
        pastContributionsIncluded: true,
        signedAt: String(body["signed_at"] ?? new Date(now()).toISOString()),
        source: "backfill",
        note: String(body["note"] ?? ""),
        evidence: { repo: GENERATED_CONFIG.github.offlineRepo, path: evidence.path, sha256: evidence.sha256 },
      });
      await ops(c, "backfill-ocla", oclaId, orgSlug);
      let enrollUrl: string | undefined;
      const pocEmail = ((body["poc"] ?? {}) as Record<string, unknown>)["email"];
      if (typeof pocEmail === "string" && pocEmail.includes("@")) {
        enrollUrl = `${portalBase}/enroll?t=${await signEnrollmentToken(env.OIDC_CLIENT_SECRET ?? "ops", oclaId, pocEmail, now())}`;
      }
      return c.json({ imported: oclaId, orgSlug, record: path, evidenceVerified: true, pocEnrollmentUrl: enrollUrl });
    });

    app.post("/admin/backfill-icla", async (c) => {
      if (!opsGuard(c)) return c.json({ error: "forbidden" }, 403);
      const body = (await opsForm(c)) as Record<string, unknown>;
      const evidence = body["evidence"] as { path?: string; sha256?: string } | undefined;
      if (!evidence?.path || !evidence?.sha256) return c.json({ error: "evidence pointer is required" }, 400);
      const ev = await verifyEvidence({ readOffline: async (p) => {
        const api = portalApi(env, fetcher, now);
        const res = await api.request(GENERATED_CONFIG.github.dataInstallationId, "GET", `/repos/${GENERATED_CONFIG.github.offlineRepo}/contents/${p}`);
        if (res.status !== 200) return undefined;
        const doc = JSON.parse(res.body) as { content?: string; encoding?: string };
        return doc.encoding === "base64" ? Buffer.from(doc.content ?? "", "base64").toString("utf8") : (doc.content ?? "");
      } }, { repo: GENERATED_CONFIG.github.offlineRepo, path: evidence.path, sha256: evidence.sha256 });
      if (!ev.valid) return c.json({ error: ev.reason }, 400);
      const login = String(body["github_login"] ?? "").toLowerCase();
      const sub = String(body["ribose_id_sub"] ?? "");
      if (!login || !sub) return c.json({ error: "github_login and ribose_id_sub are required" }, 400);
      const iclaVersion = String(body["icla_version"] ?? GENERATED_CONFIG.legal.current.icla);
      const edition = editionText(GENERATED_CONFIG, "icla", iclaVersion);
      if (!edition) return c.json({ error: "unknown icla edition" }, 400);
      const api = portalApi(env, fetcher, now);
      const { path } = await appendRecord({ api, installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now }, "icla", {
        ribose_id_sub: sub,
        github_login: login,
        github_id: Number(body["github_id"] ?? 0),
        name: String(body["name"] ?? ""),
        email: String(body["email"] ?? ""),
        email_verified: false,
        alt_email: null,
        country: String(body["country"] ?? ""),
        claEdition: { kind: "icla", version: iclaVersion, textSha256: edition.sha256 },
        signedAt: String(body["signed_at"] ?? new Date(now()).toISOString()),
        source: "backfill",
        past_contributions_included: true,
        note: String(body["note"] ?? "evidence-backed import; identity binding follows at first portal sign-in"),
        evidence: { repo: GENERATED_CONFIG.github.offlineRepo, path: evidence.path, sha256: evidence.sha256 },
      });
      await ops(c, "backfill-icla", login);
      return c.json({ imported: login, record: path, evidenceVerified: true });
    });

    app.post("/admin/invite-poc", async (c) => {
      if (!opsGuard(c)) return c.json({ error: "forbidden" }, 403);
      const body = (await opsForm(c)) as Record<string, unknown>;
      const oclaId = String(body["ocla_id"] ?? "");
      const email = String(body["email"] ?? "").toLowerCase();
      if (!oclaId || !email.includes("@")) return c.json({ error: "ocla_id and email are required" }, 400);
      const token = await signEnrollmentToken(env.OIDC_CLIENT_SECRET ?? "ops", oclaId, email, now());
      await ops(c, "invite-poc", oclaId, email);
      return c.json({ inviteUrl: `${portalBase}/enroll?t=${token}`, gatedOn: `${email} verified on the claimant's identity account` });
    });

    app.post("/admin/approve-request", async (c) => {
      if (!opsGuard(c)) return c.json({ error: "forbidden" }, 403);
      const body = (await opsForm(c)) as Record<string, unknown>;
      const db = d1(env);
      if (!db) return c.json({ error: "join queue unavailable" }, 503);
      const requestId = String(body["request_id"] ?? "");
      const pending = (await db.prepare("SELECT * FROM join_requests WHERE id = ? LIMIT 1").bind(requestId).first<Record<string, unknown>>());
      if (!pending) return c.json({ error: "no such request" }, 404);
      // staff bypass: the LEGAL outcome is still the append-only mod, recorded as staff-approved
      const api = portalApi(env, fetcher, now);
      await appendRecord({ api, installationId: GENERATED_CONFIG.github.dataInstallationId, dataRepo: GENERATED_CONFIG.github.dataRepo, now }, "ocla-mod", {
        id: randomToken(),
        oclaId: String(pending["ocla_id"]),
        add: [{ githubLogin: String(pending["login"]), email: (pending["email"] as string) ?? null, name: String(pending["ribose_sub"]), title: "staff bypass approval" }],
        recordedAt: new Date(now()).toISOString(),
        actorRiboseSub: "ops",
        reason: "staff bypass approval",
      });
      await decideRequest(db, requestId, "approved", "ops", new Date(now()).toISOString());
      await ops(c, "bypass-approve", requestId);
      return c.json({ approved: requestId });
    });

    app.get("/admin/audit", async (c) => {
      if (!opsGuard(c)) return c.json({ error: "forbidden" }, 403);
      const db = d1(env);
      if (!db) return c.json({ entries: [] });
      const res = await db.prepare("SELECT * FROM audit_log ORDER BY at DESC LIMIT 100").bind().all<Record<string, unknown>>();
      return c.json({ entries: res.results ?? [] });
    });
  }

  app.notFound((c) => c.json({ error: "not found" }, 404));
  // Every unhandled exception leaves a trace (the Worker tail is the
  // diagnostic record): a contributor meeting a bare 500 owes us no
  // debugging labor (riboseinc/cla#155).
  app.onError((err, c) => {
    console.error("unhandled exception", c.req.method, c.req.path, (err as Error).stack ?? String(err));
    return c.json({ error: "internal error" }, 500);
  });
  return app;
}

export { resetOidcCaches };

function reposFromInstallation(payload: Record<string, unknown>): string[] {
  const repos = payload["repositories"];
  return Array.isArray(repos) ? repos.map((r) => (r as Record<string, unknown>)["full_name"] as string).filter(Boolean) : [];
}
