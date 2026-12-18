ALTER TABLE attachments ADD COLUMN sha256 text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
 ADD COLUMN source_created_at timestamptz, ADD COLUMN import_order integer;
ALTER TABLE items ADD COLUMN source_created_at timestamptz, ADD COLUMN source_updated_at timestamptz;

CREATE TABLE unresolved_links (
 workspace_id uuid NOT NULL, source_id uuid NOT NULL, id uuid NOT NULL,
 PRIMARY KEY(source_id,id),
 FOREIGN KEY(workspace_id,source_id) REFERENCES items(workspace_id,id)
);
CREATE INDEX ON item_links(source_id);
CREATE INDEX ON attachments(item_id) WHERE removed_at IS NULL;
CREATE OR REPLACE FUNCTION require_content() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE subject uuid;
BEGIN
 IF TG_TABLE_NAME='items' THEN subject:=NEW.id;
 ELSIF TG_TABLE_NAME='attachments' THEN subject:=OLD.item_id;
 ELSE subject:=OLD.source_id; END IF;
 IF EXISTS (SELECT 1 FROM items WHERE id=subject AND body !~ '[^[:space:]]'
   AND number_value IS NULL AND date_value IS NULL AND task_status IS NULL
   AND NOT EXISTS(SELECT 1 FROM attachments WHERE item_id=subject AND removed_at IS NULL)
   AND NOT EXISTS(SELECT 1 FROM item_links WHERE source_id=subject)
   AND NOT EXISTS(SELECT 1 FROM unresolved_links WHERE source_id=subject))
 THEN RAISE EXCEPTION 'content_required' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER unresolved_content AFTER DELETE ON unresolved_links
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_content();

-- Jobs are actor scoped. Expiry retires bytes and the private document, never receipts.
CREATE TABLE transfer_jobs (
 actor uuid REFERENCES accounts, id uuid, PRIMARY KEY(actor,id),
 kind text NOT NULL CHECK(kind IN ('export','import')),
 status text NOT NULL CHECK(status IN ('queued','working','ready','failed','closed','complete')),
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '2 hours',
 worker uuid, lease_until timestamptz, attempts int NOT NULL DEFAULT 0,
 request jsonb NOT NULL, request_hash text NOT NULL, digest text, document jsonb, plan jsonb, problem jsonb
);
CREATE INDEX ON transfer_jobs(status,expires_at);
CREATE TABLE transfer_objects (
 object_key text PRIMARY KEY, actor uuid NOT NULL, job uuid NOT NULL, worker uuid,
 FOREIGN KEY(actor,job) REFERENCES transfer_jobs(actor,id)
);
CREATE INDEX ON transfer_objects(actor,job);
CREATE TABLE transfer_receipts (
 actor uuid, job uuid, operation uuid, plan_id uuid NOT NULL,
 workspace_id uuid NOT NULL REFERENCES workspaces, digest text NOT NULL,
 sources text[] NOT NULL, result jsonb NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now(),
 undone_at timestamptz,
 PRIMARY KEY(actor,operation), FOREIGN KEY(actor,job) REFERENCES transfer_jobs(actor,id)
);
CREATE INDEX ON transfer_receipts(actor,job);
CREATE INDEX ON transfer_receipts(actor,digest);
CREATE TABLE transfer_items (
 actor uuid, operation uuid, ref text, item_id uuid NOT NULL UNIQUE REFERENCES items,
 PRIMARY KEY(actor,operation,ref), FOREIGN KEY(actor,operation) REFERENCES transfer_receipts(actor,operation)
);
