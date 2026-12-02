-- The discovery walk's cursor (issue #148 recurrence): one row, the
-- walking position across installations x repositories. The walk
-- enumerates open pull requests directly — seeding the open_prs index
-- for PRs whose webhooks never arrived (lost deliveries, webhook
-- silence) — so every open PR head converges to a posted verdict
-- without depending on delivery luck. Operational state only.
CREATE TABLE IF NOT EXISTS walk_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cursor_json TEXT,
  updated_at TEXT NOT NULL
);
