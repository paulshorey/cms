CREATE TABLE api_keys (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 name text NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 100),
 key_prefix text NOT NULL CHECK (length(key_prefix) <= 32),
 token_hash text UNIQUE NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
 scope text NOT NULL CHECK (scope IN ('read', 'write')),
 all_workspaces boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz,
 last_used_at timestamptz,
 revoked_at timestamptz
);
CREATE INDEX ON api_keys(account_id, created_at DESC);

CREATE TABLE api_key_workspaces (
 api_key_id uuid NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
 workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 PRIMARY KEY (api_key_id, workspace_id)
);
CREATE INDEX ON api_key_workspaces(workspace_id);

-- Soft-revoke keys instead of deleting them so immutable revision history stays intact.
ALTER TABLE item_revisions
 ADD COLUMN api_key_id uuid REFERENCES api_keys(id) ON DELETE RESTRICT;
