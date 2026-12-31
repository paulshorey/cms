DROP TRIGGER attachment_content ON attachments;
DROP TRIGGER link_content ON item_links;
DROP TRIGGER unresolved_content ON unresolved_links;
DROP TRIGGER item_content ON items;

-- Require qualifying content only when creating a new item (never on updates,
-- attachment/link removals, or restored backups carrying previously emptied items).
CREATE OR REPLACE FUNCTION require_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.source_created_at IS NULL AND item_lacks_content(NEW.id)
 THEN RAISE EXCEPTION 'content_required' USING ERRCODE = '23514'; END IF;
 RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER item_content AFTER INSERT ON items
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_content();
