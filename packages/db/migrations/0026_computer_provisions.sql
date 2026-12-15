-- One on-demand guest per explicitly authorized source, independent of run lifetime.
-- Keep the reservation after owner deletion so the next provision uses a fresh UUID.
CREATE TABLE computer_provisions (
  actor jsonb NOT NULL,
  runtime text NOT NULL CHECK (runtime IN ('vz','container')),
  sandbox_id uuid NOT NULL UNIQUE,
  ready boolean NOT NULL DEFAULT false,
  PRIMARY KEY(actor,runtime)
);
