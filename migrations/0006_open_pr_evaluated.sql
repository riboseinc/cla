-- The missing-check backfill (issue #148): a required cla/ribose whose
-- run never materialized (lost webhook inside a GitHub API storm) gives
-- a protected PR nothing to observe and nothing to retry — the merge
-- deadlocks silently. evaluated_sha records which head sha the App last
-- posted a verdict run for, so the cron can find indexed PR heads whose
-- check is still missing and back-fill them without waiting for a push.
ALTER TABLE open_prs ADD COLUMN evaluated_sha TEXT;
