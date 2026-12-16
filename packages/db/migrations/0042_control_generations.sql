-- aos:compat expand
-- Zero-downtime updates (docs/zero-downtime-update.md): two Control "generations" share this database while the old one finishes the
-- runs it owns and the new one takes new work. Only additions: an older Control that does not know these tables and the new column
-- keeps working (it inserts native_runs without owner_generation, which stays NULL = "no generation", the pre-generation meaning).
-- control_generations: one row per Control process started in generation mode; alive = recent heartbeat and a live state.
CREATE TABLE control_generations (
 id text PRIMARY KEY CHECK(length(id) BETWEEN 8 AND 64),
 version text NOT NULL CHECK(length(version) BETWEEN 1 AND 64),
 root text NOT NULL CHECK(length(root) BETWEEN 1 AND 4096),
 port integer NOT NULL CHECK(port BETWEEN 1 AND 65535),
 pid integer NOT NULL CHECK(pid>0),
 state text NOT NULL CHECK(state IN ('starting','standby','active','draining','retired','failed')),
 started_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 heartbeat_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 promoted_at timestamptz,
 drain_started_at timestamptz,
 ended_at timestamptz
);
CREATE INDEX control_generations_state ON control_generations(state,heartbeat_at);
-- control_leases: single-leader resources (chat channels, schedulers). The holder renews before expires_at; every new holder gets a
-- higher epoch, so work fenced by an epoch can tell a stale leader.
CREATE TABLE control_leases (
 name text PRIMARY KEY CHECK(length(name) BETWEEN 1 AND 64),
 holder text NOT NULL CHECK(length(holder) BETWEEN 1 AND 64),
 epoch integer NOT NULL CHECK(epoch>0),
 expires_at timestamptz NOT NULL,
 acquired_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- The generation that runs a native run (NULL: started before generation mode, or by a Control without it).
ALTER TABLE native_runs ADD COLUMN owner_generation text CHECK(owner_generation IS NULL OR length(owner_generation) BETWEEN 8 AND 64);
CREATE INDEX native_runs_owner ON native_runs(owner_generation,state);
