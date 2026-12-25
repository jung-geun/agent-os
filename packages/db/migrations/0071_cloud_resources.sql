-- aos:compat expand
-- Independent of the private remote-vm file and its older readers.
CREATE TABLE IF NOT EXISTS cloud_resources (
 id TEXT PRIMARY KEY NOT NULL,
 provider TEXT NOT NULL, account_id TEXT NOT NULL, source TEXT, provider_account TEXT, network_ref TEXT, account_user TEXT, domain_name TEXT, project TEXT, region TEXT,
 kind TEXT NOT NULL CHECK(kind IN ('instance','volume','snapshot','image','network','subnet','router','port','floating_ip','security_group','key_pair','load_balancer','bucket','database','cluster','domain','project','user','other')),
 provisioned_here INTEGER NOT NULL DEFAULT 0, ssh_host_id TEXT, subkind TEXT, provider_id TEXT, name TEXT NOT NULL, description TEXT NOT NULL, purpose TEXT NOT NULL,
 environment TEXT NOT NULL CHECK(environment IN ('test','production')), parent_id TEXT REFERENCES cloud_resources(id),
 session_id TEXT, run_id TEXT, requester TEXT NOT NULL, created_at TEXT NOT NULL, removal_at TEXT,
 state TEXT NOT NULL CHECK(state IN ('planned','active','stopped','deleting','deleted','missing','unknown')),
 last_checked_at TEXT, last_used_at TEXT, usage_source TEXT, unattached INTEGER, delete_requested INTEGER NOT NULL DEFAULT 0, last_seen TEXT, hourly_usd REAL CHECK(hourly_usd IS NULL OR hourly_usd >= 0), price_source TEXT, notes TEXT,
 CHECK(hourly_usd IS NULL OR price_source IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS cloud_resources_lookup ON cloud_resources(provider,account_id,kind,provider_id);
CREATE INDEX IF NOT EXISTS cloud_resources_monitor ON cloud_resources(account_id,state);
CREATE TABLE IF NOT EXISTS cloud_resource_digest (id INTEGER PRIMARY KEY CHECK(id=1), fingerprint TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS cloud_resource_monitor_lease (id INTEGER PRIMARY KEY CHECK(id=1), holder TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS cloud_resources_ssh_host ON cloud_resources(ssh_host_id) WHERE ssh_host_id IS NOT NULL;
