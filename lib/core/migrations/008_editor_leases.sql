CREATE TABLE workspace_editor_leases (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  editor_id uuid NOT NULL,
  session_hash text,
  epoch bigint NOT NULL DEFAULT 1 CHECK (epoch > 0),
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  released_at timestamptz,
  PRIMARY KEY (workspace_id, account_id)
);
CREATE INDEX ON workspace_editor_leases (account_id, session_hash)
  WHERE released_at IS NULL AND session_hash IS NOT NULL;
