ALTER TABLE accounts
 ADD COLUMN session_version integer NOT NULL DEFAULT 0 CHECK (session_version >= 0);

CREATE INDEX ON session ((sess->>'accountId'));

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
 ADD CONSTRAINT api_keys_root_disallows_all_workspaces CHECK (root_item_id IS NULL OR NOT all_workspaces);
CREATE INDEX ON api_keys (root_item_id) WHERE root_item_id IS NOT NULL;

CREATE TABLE api_key_operations (
 account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 operation_id uuid NOT NULL,
 execution_id uuid NOT NULL,
 kind text NOT NULL CHECK (kind IN ('create', 'rotate', 'revoke', 'revoke_all')),
 status text NOT NULL CHECK (status IN ('pending', 'committed', 'cancelled')),
 target_key_id uuid,
 created_key_id uuid,
 revoked_count integer NOT NULL DEFAULT 0 CHECK (revoked_count >= 0),
 recorded_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT (now() + interval '5 minutes'),
 PRIMARY KEY (account_id, operation_id)
);
CREATE INDEX ON api_key_operations (account_id, recorded_at DESC);

CREATE OR REPLACE FUNCTION item_lacks_content(subject uuid) RETURNS boolean LANGUAGE sql AS $$
 SELECT EXISTS (
   SELECT 1 FROM items
   WHERE id = subject
     AND body !~ '[^[:space:]]'
     AND number_value IS NULL
     AND date_value IS NULL
     AND task_status IS NULL
     AND NOT EXISTS (SELECT 1 FROM attachments WHERE item_id = subject AND removed_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM item_links WHERE source_id = subject)
     AND NOT EXISTS (SELECT 1 FROM unresolved_links WHERE source_id = subject)
 )
$$;

CREATE OR REPLACE FUNCTION require_content() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE subject uuid;
BEGIN
 IF TG_TABLE_NAME = 'items' THEN subject := NEW.id;
 ELSIF TG_TABLE_NAME = 'attachments' THEN subject := OLD.item_id;
 ELSE subject := OLD.source_id; END IF;
 IF item_lacks_content(subject)
 THEN RAISE EXCEPTION 'content_required' USING ERRCODE = '23514'; END IF;
 RETURN NULL;
END $$;
