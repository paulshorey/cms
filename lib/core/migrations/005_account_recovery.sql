ALTER TABLE accounts
 ADD COLUMN credential_version integer NOT NULL DEFAULT 0 CHECK (credential_version >= 0);

CREATE UNIQUE INDEX accounts_auth_subject_lower_idx ON accounts (lower(auth_subject));

CREATE TABLE password_resets (
 request_id uuid PRIMARY KEY,
 account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 credential_version integer NOT NULL CHECK (credential_version >= 0),
 code_hash text CHECK (code_hash IS NULL OR code_hash ~ '^[0-9a-f]{64}$'),
 requested_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON password_resets(account_id, requested_at);
CREATE INDEX ON password_resets(requested_at);
