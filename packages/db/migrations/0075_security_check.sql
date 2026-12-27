-- aos:compat expand
-- 보안 점검 (docs/security-check.md): folders the user picked, their scans and findings. Nothing here is written until a folder is picked.
CREATE TABLE IF NOT EXISTS security_targets (
 id TEXT PRIMARY KEY NOT NULL,
 project_id TEXT, name TEXT NOT NULL, root TEXT NOT NULL UNIQUE,
 options TEXT NOT NULL, repo TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS security_scans (
 id TEXT PRIMARY KEY NOT NULL,
 target_id TEXT NOT NULL REFERENCES security_targets(id) ON DELETE CASCADE,
 kind TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('running','succeeded','partial','failed')),
 trigger TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, commit_sha TEXT,
 covered TEXT NOT NULL DEFAULT '[]', not_checked TEXT NOT NULL DEFAULT '[]', not_checked_total INTEGER NOT NULL DEFAULT 0,
 changes TEXT, error TEXT, session_id TEXT, run_id TEXT,
 -- What the sub-agents of a running code review reported so far (checked by Control); empty again when it ends.
 report TEXT
);
CREATE INDEX IF NOT EXISTS security_scans_target ON security_scans(target_id,started_at);
-- One scan of a folder at a time, across generations too.
CREATE UNIQUE INDEX IF NOT EXISTS security_scans_running ON security_scans(target_id,kind) WHERE state='running';
CREATE TABLE IF NOT EXISTS security_findings (
 id TEXT PRIMARY KEY NOT NULL,
 target_id TEXT NOT NULL REFERENCES security_targets(id) ON DELETE CASCADE,
 fingerprint TEXT NOT NULL, kind TEXT NOT NULL, severity TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('new','open','fixed','accepted')),
 detail TEXT NOT NULL,
 -- What a later scan must have covered before this finding may count as fixed (files, or @github/<list>).
 coverage TEXT NOT NULL,
 first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, fixed_at TEXT, last_scan_id TEXT,
 accepted_reason TEXT, accepted_until TEXT, accepted_by TEXT,
 UNIQUE(target_id,fingerprint)
);
-- 고치기: one change per finding, in a worktree and on a branch of its own (security-fix.ts).
CREATE TABLE IF NOT EXISTS security_fixes (
 id TEXT PRIMARY KEY NOT NULL,
 target_id TEXT NOT NULL REFERENCES security_targets(id) ON DELETE CASCADE,
 finding_id TEXT NOT NULL REFERENCES security_findings(id) ON DELETE CASCADE,
 state TEXT NOT NULL CHECK(state IN ('preparing','ready','publishing','published','failed','discarded')),
 branch TEXT NOT NULL, base TEXT NOT NULL, base_sha TEXT, title TEXT NOT NULL, dir TEXT NOT NULL, repo_dir TEXT NOT NULL,
 publish INTEGER NOT NULL DEFAULT 0, can_publish INTEGER NOT NULL DEFAULT 0,
 report TEXT NOT NULL DEFAULT '{}', url TEXT, error TEXT, session_id TEXT, run_id TEXT,
 created_at TEXT NOT NULL, created_by TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS security_fixes_target ON security_fixes(target_id,created_at);
CREATE UNIQUE INDEX IF NOT EXISTS security_fixes_active ON security_fixes(finding_id) WHERE state IN ('preparing','ready','publishing');
-- Answers of osv.dev: by package and version (short-lived), and advisories by id and change time.
CREATE TABLE IF NOT EXISTS security_osv_cache (
 key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, fetched_at INTEGER NOT NULL
);
