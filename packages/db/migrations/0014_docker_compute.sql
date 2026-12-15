-- The 'docker' compute_reservations resource kind is declared in 0007_desktop_voice_workspace.sql (SQLite cannot replace a
-- CHECK constraint in place; migrations always run in order on a fresh database).
CREATE TABLE docker_compute (
  resource_id uuid NOT NULL PRIMARY KEY,
  container_id text UNIQUE CHECK ((length(container_id)=64 AND container_id NOT GLOB '*[^a-f0-9]*')),
  tenant text NOT NULL,
  generation text NOT NULL,
  memory_bytes bigint NOT NULL CHECK (memory_bytes > 0),
  operation text NOT NULL CHECK (operation IN ('container','build')),
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (tenant,generation) REFERENCES docker_tenants(tenant,generation)
);
