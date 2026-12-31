# Changelog

All notable changes to the Ribose CLA app (`ribose-cla`) are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and releases are cut as SemVer tags (`vX.Y.Z`).

## [1.0.1] — 2026-12-31

### Fixed

- `/healthz` reports the kernel version from `packages/kernel/package.json`
  (it stayed `"0.1.0"` after the v1.0.0 version bump because it was a
  hand-written constant).
- `GithubApi` logs every non-OK GitHub response with status, path,
  `x-ratelimit-limit` / `x-ratelimit-remaining` / `x-ratelimit-reset`
  headers and a 200-char body snippet — a 403 is now diagnosable as
  rate-limit vs permission in Workers Logs (issue #164).

## [1.0.0] — 2026-12-31

The first tagged release of the Ribose CLA GitHub App and portal.

### Fixed

- Snapshot reads are ETag-conditional: record blob reads send `If-None-Match`
  and a 304 no longer counts against the GitHub installation rate limit
  (the 2026-12-31 rate-limit outage).
- Bot-only pull requests and default-branch pushes (dependabot[bot],
  github-actions[bot], …) pass without loading the cla-data snapshot — the
  check still posts success with zero record reads.
- The ES256 DER test fixture no longer strips trailing zero bytes from
  signature components (the flaky identity-first sign-in test).

### Included since the start of the estate deployment

- `cla/ribose` required check enforcement with the pure evaluation kernel.
- Portal sign-in via Ribose ID (identity-first and GitHub dual flow), ICLA
  signing, OCLA management, verified commit emails.
- Comment signing (`@ribose-cla agree` on PRs and on the signature venue).
- Default-branch push evaluation, discovery walk, sweep and missing-check
  backfill.
- Workers Logs observability in the instance deploy configs.
