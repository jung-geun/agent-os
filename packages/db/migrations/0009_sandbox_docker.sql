CREATE TABLE docker_tenants (
 tenant text NOT NULL,
 generation text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('main','agent')),
 tenant_id text NOT NULL,
 deleted_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 PRIMARY KEY(tenant,generation)
);
CREATE TABLE docker_images (
 tenant text NOT NULL,
 generation text NOT NULL,
 image_id text NOT NULL,
 image_references jsonb NOT NULL DEFAULT '[]',
 pulled_reference text,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 PRIMARY KEY(tenant,generation,image_id),
 FOREIGN KEY(tenant,generation) REFERENCES docker_tenants(tenant,generation)
);
CREATE TABLE docker_execs (
 exec_id text NOT NULL PRIMARY KEY,
 container_id text NOT NULL,
 tenant text NOT NULL,
 generation text NOT NULL,
 FOREIGN KEY(tenant,generation) REFERENCES docker_tenants(tenant,generation)
);
