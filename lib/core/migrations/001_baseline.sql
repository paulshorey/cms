CREATE TABLE accounts(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), auth_subject text UNIQUE NOT NULL,
 password_hash text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE session(sid varchar PRIMARY KEY, sess json NOT NULL, expire timestamp NOT NULL);
CREATE INDEX ON session(expire);
CREATE TABLE workspaces(
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES accounts, name text NOT NULL CHECK(btrim(name)<>''),
 revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON workspaces(owner_id);
CREATE TABLE workspace_members(
 workspace_id uuid REFERENCES workspaces, account_id uuid REFERENCES accounts,
 role text NOT NULL CHECK(role IN ('editor','viewer')),
 granted_by uuid NOT NULL REFERENCES accounts, granted_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,account_id)
);
CREATE INDEX ON workspace_members(account_id,workspace_id);
CREATE TABLE items(
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces,
 parent_id uuid CHECK(parent_id<>id), sort_key bigint NOT NULL CHECK(sort_key>0),
 body text NOT NULL DEFAULT '', number_value numeric, date_value date,
 task_status text CHECK(task_status IN ('open','done')), due_on date, completed_at timestamptz,
 archived boolean NOT NULL DEFAULT false, version bigint NOT NULL DEFAULT 1 CHECK(version>0),
 created_by uuid NOT NULL REFERENCES accounts, updated_by uuid NOT NULL REFERENCES accounts,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(workspace_id,id),
 FOREIGN KEY(workspace_id,parent_id) REFERENCES items(workspace_id,id) ON DELETE RESTRICT,
 CHECK(due_on IS NULL OR task_status IS NOT NULL),
 CHECK((completed_at IS NOT NULL) = (task_status IS NOT DISTINCT FROM 'done'))
);
CREATE INDEX ON items(workspace_id,parent_id,sort_key,id);
CREATE TABLE item_links(
 workspace_id uuid, source_id uuid, target_id uuid, created_by uuid NOT NULL REFERENCES accounts,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id,source_id,target_id),
 CHECK(source_id<>target_id),
 FOREIGN KEY(workspace_id,source_id) REFERENCES items(workspace_id,id),
 FOREIGN KEY(workspace_id,target_id) REFERENCES items(workspace_id,id)
);
CREATE INDEX ON item_links(workspace_id,target_id,source_id);
CREATE TABLE attachments(
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL, item_id uuid NOT NULL, object_key text UNIQUE NOT NULL,
 original_name text NOT NULL, media_type text NOT NULL, byte_size bigint NOT NULL CHECK(byte_size>0),
 created_by uuid NOT NULL REFERENCES accounts, created_at timestamptz NOT NULL DEFAULT now(),
 removed_at timestamptz,
 FOREIGN KEY(workspace_id,item_id) REFERENCES items(workspace_id,id)
);
CREATE INDEX ON attachments(workspace_id,item_id,created_at);
CREATE TABLE item_revisions(
 workspace_id uuid, item_id uuid, version bigint CHECK(version>0), actor_id uuid NOT NULL REFERENCES accounts,
 recorded_at timestamptz NOT NULL DEFAULT now(), mutation_id uuid NOT NULL, action text NOT NULL,
 state jsonb NOT NULL, change jsonb NOT NULL, PRIMARY KEY(workspace_id,item_id,version),
 FOREIGN KEY(workspace_id,item_id) REFERENCES items(workspace_id,id)
);
CREATE TABLE mutation_receipts(
 workspace_id uuid REFERENCES workspaces, actor_id uuid REFERENCES accounts, mutation_id uuid,
 request_hash text NOT NULL, result jsonb NOT NULL, committed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,actor_id,mutation_id)
);

CREATE FUNCTION immutable_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'immutable %', TG_TABLE_NAME USING ERRCODE='23514'; END $$;
CREATE TRIGGER immutable_attachment BEFORE UPDATE OF id,workspace_id,item_id,object_key ON attachments
 FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_item BEFORE UPDATE OF id,workspace_id,created_by,created_at ON items
 FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_revision BEFORE UPDATE OR DELETE ON item_revisions
 FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_link BEFORE UPDATE ON item_links FOR EACH ROW EXECUTE FUNCTION immutable_record();

-- Check at commit so the first upload or outgoing link can be inserted after the item.
CREATE FUNCTION require_content() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE subject uuid;
BEGIN
 IF TG_TABLE_NAME='items' THEN subject:=NEW.id;
 ELSIF TG_TABLE_NAME='attachments' THEN subject:=OLD.item_id;
 ELSE subject:=OLD.source_id; END IF;
 IF EXISTS (SELECT 1 FROM items WHERE id=subject AND body !~ '[^[:space:]]'
   AND number_value IS NULL AND date_value IS NULL AND task_status IS NULL
   AND NOT EXISTS(SELECT 1 FROM attachments WHERE item_id=subject AND removed_at IS NULL)
   AND NOT EXISTS(SELECT 1 FROM item_links WHERE source_id=subject))
 THEN RAISE EXCEPTION 'content_required' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER item_content AFTER INSERT OR UPDATE ON items
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_content();
CREATE CONSTRAINT TRIGGER attachment_content AFTER UPDATE OR DELETE ON attachments
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_content();
CREATE CONSTRAINT TRIGGER link_content AFTER DELETE ON item_links
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_content();

CREATE FUNCTION active_ids(space uuid) RETURNS TABLE(id uuid) LANGUAGE sql STABLE AS $$
 WITH RECURSIVE visible(id) AS (
   SELECT id FROM items WHERE workspace_id=space AND parent_id IS NULL AND NOT archived
   UNION ALL
   SELECT i.id FROM items i JOIN visible p ON p.id=i.parent_id WHERE i.workspace_id=space AND NOT i.archived
 ) SELECT id FROM visible
$$;
