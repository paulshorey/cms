CREATE TABLE login_attempts (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 subject_lower text NOT NULL CHECK (length(subject_lower) <= 128),
 ip text NOT NULL CHECK (length(ip) <= 128),
 attempted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON login_attempts (subject_lower, attempted_at DESC);
CREATE INDEX ON login_attempts (ip, attempted_at DESC);
CREATE INDEX ON login_attempts (attempted_at);

ALTER TABLE api_keys
 ADD COLUMN root_item_id uuid REFERENCES items(id) ON DELETE RESTRICT,
 ADD COLUMN last_used_ip text CHECK (last_used_ip IS NULL OR length(last_used_ip) <= 128),
 ADD CONSTRAINT api_keys_root_requires_single_scope CHECK (root_item_id IS NULL OR NOT all_workspaces);
CREATE INDEX ON api_keys (root_item_id) WHERE root_item_id IS NOT NULL;
