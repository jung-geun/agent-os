CREATE TABLE model_requests (
  id uuid NOT NULL PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES runs(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  lease_epoch bigint NOT NULL CHECK (lease_epoch >= 0),
  connection_id uuid NOT NULL,
  provider text NOT NULL,
  model_id text NOT NULL,
  state text NOT NULL DEFAULT 'started' CHECK (state IN ('started','completed','interrupted')),
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  total_tokens bigint NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  error_code text,
  started_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at timestamptz,
  FOREIGN KEY(run_id,agent_id) REFERENCES runs(id,agent_id),
  CHECK ((state = 'started') = (finished_at IS NULL))
);
CREATE INDEX model_requests_run ON model_requests(run_id);
